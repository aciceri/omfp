/**
 * Updates of omfp from inside omfp (D-41): a release staged in the data directory (`omfp evolve`) becomes the running
 * one. When only its windows differ, the daemon serves the new bundle at once. When the daemon's own code differs, it
 * is started again by its launcher, once nothing runs that the restart would cut (`KernelContext.busy`) or when a
 * window asks for it. A release that starts is on trial for {@link TRIAL_MS}: a crash in that time brings the version
 * before back (`launch.ts`).
 *
 * The daemon of an installation that names its trunk also keeps itself on it (D-43): it looks at the trunk
 * {@link FIRST_LOOK_MS} after it starts and every {@link LOOK_MS}, and applies what `releases/follow.ts` finds or makes
 * for the trunk's head through the same turn-taking as a window's `releases.apply`. A look never fails into the
 * kernel: what it could not do is said in the log, once while it stays the same.
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ReleaseInfo, ReleasesState } from "@omfp/protocol";
import type { KernelContext } from "../kernel/context.ts";
import { Params } from "../kernel/errors.ts";
import { evolve } from "../releases/evolve.ts";
import { ATTEMPTS, look, readFollowed, writeFollowed } from "../releases/follow.ts";
import { type ManifestRead, readManifest, shown, type Trunk } from "../releases/installation.ts";
import {
  listReleases,
  moveTo,
  NO_RELEASE,
  pruneReleases,
  type Release,
  readRelease,
  readState,
  releaseUi,
  releaseWeb,
  type State,
  undone,
  writeState,
} from "../releases/store.ts";
import { logicDigest, treeDigest } from "../releases/tree.ts";
import { gitTrunk, type TrunkRepository } from "../releases/trunk.ts";
import { RpcFailure } from "../rpc.ts";
import { systemClock } from "./jobs/clock.ts";

/** How long a release must run to be trusted. */
export const TRIAL_MS = 60_000;
/** How often a waiting restart looks whether work still runs. */
const IDLE_CHECK_MS = 2_000;
/** How long after its start a daemon first looks at its trunk. */
export const FIRST_LOOK_MS = 30_000;
/** How often it looks again. */
export const LOOK_MS = 300_000;

/** What following a trunk takes from outside the daemon (D-43). */
export interface FollowingOptions {
  /**
   * Whether this is the installation's own daemon: the one on the default data directory, or the one its service's
   * unit names. Another daemon a person or an agent starts beside it, to try something, follows nothing.
   */
  readonly own: boolean;
  /** The trunk's repository; default git over `<data>/releases/trunk.git`. Tests pass a stand-in. */
  readonly trunk?: (trunk: Trunk) => TrunkRepository;
  /** Makes a release; default `evolve`. Tests pass a stand-in for its minute of work. */
  readonly evolve?: typeof evolve;
}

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
    for (const method of ["releases.list", "releases.apply", "releases.undo", "releases.restart", "releases.follow"]) {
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
  /** Makes `target` what the state names, in its turn; a state that names it already is left as it is. */
  const settle = (target: string | null): Promise<void> => {
    const turn = changing.then(async () => {
      if (target !== state.current) await change(moveTo(state, target, !waiting));
    });
    changing = turn.catch(() => undefined);
    return turn;
  };

  const following = options.following;
  /** What `installation.json` says to this daemon: nothing, unless the daemon is the installation's own. */
  const manifest = (): ManifestRead => (following?.own ? readManifest(k.paths.configDir) : { kind: "absent" });
  let said: string | undefined;
  /** Says `line` in the log unless it was the last thing said: a trouble that stays is told once. */
  const sayOnce = (line: string) => {
    if (line !== said) k.log(line);
    said = line;
  };

  /** One look at `trunk` (DMN-2137), with what it found said in the log. */
  const lookAt = async (trunk: Trunk, trialHours: number): Promise<void> => {
    const where = `${shown(trunk.url)} ${trunk.ref}`;
    const looked = await look({
      trunk: (following?.trunk ?? ((named) => gitTrunk(dataDir, named)))(trunk),
      base: launched.base,
      trialMs: trialHours * 3_600_000,
      now: () => clock.now(),
      running: () => {
        const release = state.current === null ? undefined : readRelease(dataDir, state.current);
        if (release?.source?.landed !== false) return { release: state.current, trialSince: null };
        const since = Date.parse(release.createdAt);
        // A release that does not say when it was made has been a trial for as long as anyone knows.
        return { release: state.current, trialSince: Number.isFinite(since) ? since : 0 };
      },
      followed: () => readFollowed(dataDir),
      remember: (followed) => writeFollowed(dataDir, followed),
      has: (id) => readRelease(dataDir, id) !== undefined,
      digest: treeDigest,
      kept: async (digest) => {
        for (const release of listReleases(dataDir)) {
          // A release's name ends in the start of its program's digest; the whole digest decides.
          if (release.base !== launched.base || !release.id.endsWith(`-${digest.slice(0, 8)}`)) continue;
          if ((await treeDigest(releaseUi(dataDir, release.id))) === digest) return release.id;
        }
        return undefined;
      },
      make: async (folder, commit, title) => {
        const made = await (following?.evolve ?? evolve)({
          source: folder,
          baseUi: launched.baseUi,
          dataDir,
          title,
          origin: { commit, landed: true },
          say: (step) => k.log(`releases: the trunk's head: ${step}`),
        });
        return made.id;
      },
      apply: settle,
      scratch: async (work) => {
        const folder = await mkdtemp(join(tmpdir(), "omfp-trunk-"));
        try {
          return await work(folder);
        } finally {
          await rm(folder, { recursive: true, force: true });
        }
      },
    });
    switch (looked.kind) {
      case "unreachable":
        return sayOnce(`releases: the trunk ${where} could not be read, nothing changed: ${looked.detail}`);
      case "rested":
        return;
      case "returned":
        return sayOnce(
          `releases: a trial ran its ${trialHours} h: back on ${looked.target ?? "the installed version"}, as the trunk ${where} at ${looked.head.slice(0, 8)} gave it`,
        );
      case "handled": {
        const { head, outcome } = looked.followed;
        const at = `releases: the trunk ${where} is at ${head.slice(0, 8)}:`;
        if (outcome.kind === "applied") return sayOnce(`${at} release ${outcome.release} holds it`);
        if (outcome.kind === "installation") return sayOnce(`${at} the installed version is it`);
        if (outcome.kind === "blocked") return sayOnce(`${at} it makes no release here. ${outcome.reason}`);
        return sayOnce(`${at} try ${outcome.attempts} of ${ATTEMPTS} failed. ${outcome.reason}`);
      }
    }
  };

  /** The look that runs; a second asker waits for it instead of starting another. */
  let looking: Promise<void> | undefined;
  /** One look at the trunk the manifest names, if it names one. Never rejects. */
  const lookOnce = async (): Promise<void> => {
    try {
      const read = manifest();
      if (read.kind === "problem") sayOnce(`releases: ${read.problem}`);
      if (read.kind === "manifest") await lookAt(read.manifest.trunk, read.manifest.trialHours);
    } catch (error) {
      sayOnce(`releases: the look at the trunk failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  const follow = (): Promise<void> => {
    if (looking === undefined) {
      // Cleared in a later turn than this one, so also a look that had nothing to wait for is cleared after it is kept.
      const look: Promise<void> = lookOnce().finally(() => {
        if (looking === look) looking = undefined;
      });
      looking = look;
    }
    return looking;
  };
  let cancelLook: (() => void) | undefined;
  const lookIn = (ms: number) => {
    cancelLook = clock.at(clock.now() + ms, () => {
      lookIn(LOOK_MS);
      void follow();
    });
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
  k.methods.define("releases.follow", async () => {
    const read = manifest();
    if (read.kind === "problem") throw new RpcFailure("conflict", read.problem);
    if (read.kind === "absent") {
      throw new RpcFailure(
        "conflict",
        following?.own
          ? "This installation names no trunk: its config folder holds no installation.json."
          : "This daemon follows no trunk: it is not the installation's own daemon.",
      );
    }
    await follow();
    return describe();
  });

  if (state.trial) {
    cancelTrial = clock.at(clock.now() + TRIAL_MS, () => {
      // An update applied meanwhile has a trial of its own.
      if (waiting || state.current !== launched.release) return;
      state = { ...state, trial: false };
      writeState(dataDir, state);
    });
  }
  if (following?.own) {
    // A look may be in the middle of making a release: a restart waits for it as for any other work.
    k.busy.add(() => looking !== undefined);
    lookIn(FIRST_LOOK_MS);
  }
  k.onStop(() => {
    cancelCheck?.();
    cancelTrial?.();
    cancelLook?.();
    // The store stays open until a look that runs has ended.
    return looking;
  });
  publish();
}
