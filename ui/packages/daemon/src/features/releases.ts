/**
 * Updates of omfp from inside omfp (D-41): a release staged in the data directory (`omfp evolve`) becomes the running
 * one. When only its windows differ, the daemon serves the new bundle at once. When the daemon's own code differs, it
 * is started again by its launcher, once nothing runs that the restart would cut (`KernelContext.busy`) or when a
 * window asks for it. A release that starts is on trial for {@link TRIAL_MS}: a crash in that time brings the version
 * before back (`launch.ts`).
 */

import type { ReleaseInfo, ReleasesState } from "@omfp/protocol";
import type { KernelContext } from "../kernel/context.ts";
import { Params } from "../kernel/errors.ts";
import {
  listReleases,
  moveTo,
  NO_RELEASE,
  pruneReleases,
  type Release,
  readRelease,
  readState,
  releaseWeb,
  type State,
  undone,
  writeState,
} from "../releases/store.ts";
import { logicDigest } from "../releases/tree.ts";
import { RpcFailure } from "../rpc.ts";
import { systemClock } from "./jobs/clock.ts";

/** How long a release must run to be trusted. */
export const TRIAL_MS = 60_000;
/** How often a waiting restart looks whether work still runs. */
const IDLE_CHECK_MS = 2_000;

const info = ({ id, title, createdAt }: Release): ReleaseInfo => ({ id, title, createdAt });

export function install(k: KernelContext): void {
  const options = k.options.releases;
  if (options === undefined) {
    k.index.push({ kind: "release_changed", release: { web: k.web.mark, pending: null } });
    const unsupported = () => {
      throw new RpcFailure(
        "unsupported",
        "This daemon runs without its launcher. Start it with `omfp daemon` to update it.",
      );
    };
    for (const method of ["releases.list", "releases.apply", "releases.undo", "releases.restart"]) {
      k.methods.define(method, unsupported);
    }
    return;
  }

  const { launched, restart } = options;
  const clock = k.options.clock ?? systemClock;
  const dataDir = k.paths.dataDir;
  const webOf = (id: string | null) => (id === null ? (launched.baseWeb ?? undefined) : releaseWeb(dataDir, id));

  // A state naming anything but what the launcher started is of another installation, which this one replaces.
  let state = readState(dataDir);
  if (state.current !== launched.release) {
    state = { ...NO_RELEASE, problem: state.problem };
    writeState(dataDir, state);
  }
  // Windows opened before this start may still load files of these.
  for (const id of [state.previous, null]) {
    const web = webOf(id);
    if (web !== undefined) k.web.keep(web);
  }

  /** What this process has loaded; it stays the same whatever bundle is served. */
  const running =
    launched.release === null
      ? logicDigest(launched.baseUi)
      : Promise.resolve(readRelease(dataDir, launched.release)?.logic);
  // Read when an update comes; until then a failure concerns nobody.
  running.catch(() => undefined);

  /** Whether the state names code this process does not run. */
  let waiting = false;
  let cancelCheck: (() => void) | undefined;
  let cancelTrial: (() => void) | undefined;
  let changing: Promise<unknown> = Promise.resolve();

  const title = (id: string | null) => (id === null ? null : (readRelease(dataDir, id)?.title ?? id));
  const publish = () =>
    k.index.push({
      kind: "release_changed",
      release: { web: k.web.mark, pending: waiting ? { title: title(state.current) } : null },
    });
  const describe = (): ReleasesState => ({
    releases: listReleases(dataDir)
      .filter((release) => release.base === launched.base)
      .map(info),
    current: state.current,
    previous: state.previous,
    waiting,
    problem: state.problem,
  });

  const go = () => {
    cancelCheck?.();
    k.log(`releases: restarting on ${state.current ?? "the installed version"}`);
    restart();
  };
  const watch = () => {
    cancelCheck?.();
    cancelCheck = clock.at(clock.now() + IDLE_CHECK_MS, () => {
      if ([...k.busy].some((busy) => busy())) watch();
      else go();
    });
  };

  /** Makes `next` the state: its windows at once, its daemon when this one may stop. */
  const change = async (next: State): Promise<ReleasesState> => {
    const target = next.current === null ? undefined : readRelease(dataDir, next.current);
    if (next.current !== null && target === undefined) {
      throw new RpcFailure("not_found", `There is no complete release ${next.current}. Nothing changed.`);
    }
    if (target !== undefined && target.base !== launched.base) {
      throw new RpcFailure("conflict", `Release ${target.id} was made over another installation. Nothing changed.`);
    }
    const logic = target?.logic ?? (await logicDigest(launched.baseUi));
    waiting = logic !== (await running);
    cancelCheck?.();
    cancelCheck = undefined;
    // Only a start can fail. The installation itself needs no trial: there is nothing behind it to go back to.
    state = { ...next, trial: waiting && next.current !== null };
    writeState(dataDir, state);
    pruneReleases(dataDir, [state.current, state.previous, launched.release]);
    const web = webOf(state.current);
    if (waiting) watch();
    else if (web !== undefined) k.web.use(web);
    publish();
    return describe();
  };
  /** One change after another: each decides on the state the one before left. */
  const inTurn = (next: () => State): Promise<ReleasesState> => {
    const turn = changing.then(() => change(next()));
    changing = turn.catch(() => undefined);
    return turn;
  };

  k.methods.define("releases.list", () => describe());
  k.methods.define("releases.apply", (params) => {
    const id = new Params("releases.apply", params).string("id");
    return inTurn(() => (id === state.current ? state : moveTo(state, id, !waiting)));
  });
  k.methods.define("releases.undo", () => {
    return inTurn(() => {
      if (state.current === null && state.previous === null) {
        throw new RpcFailure("conflict", "There is no update to undo.");
      }
      return undone(state, !waiting);
    });
  });
  k.methods.define("releases.restart", () => {
    if (!waiting) throw new RpcFailure("conflict", "No update waits for a restart.");
    // After the answer left.
    cancelCheck?.();
    cancelCheck = clock.at(clock.now(), go);
    return {};
  });

  if (state.trial) {
    cancelTrial = clock.at(clock.now() + TRIAL_MS, () => {
      // An update applied meanwhile has a trial of its own.
      if (waiting || state.current !== launched.release) return;
      state = { ...state, trial: false };
      writeState(dataDir, state);
    });
  }
  k.onStop(() => {
    cancelCheck?.();
    cancelTrial?.();
  });
  publish();
}
