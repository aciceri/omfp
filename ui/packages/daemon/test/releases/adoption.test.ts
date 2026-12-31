// A real daemon beside an installed command that names another installation: when it leaves for it, when it must not,
// and that it never leaves twice for the same thing. The command and the trunk are stand-ins; the clock is manual.

import { afterEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ManualClock } from "../../src/features/jobs/clock.ts";
import { TRIAL_MS } from "../../src/features/releases.ts";
import type { Feature } from "../../src/index.ts";
import type { KernelContext } from "../../src/kernel/context.ts";
import { MANIFEST } from "../../src/releases/installation.ts";
import { readLeft } from "../../src/releases/installed.ts";
import { NO_RELEASE, readState, type State, writeState } from "../../src/releases/store.ts";
import { treeDigest } from "../../src/releases/tree.ts";
import type { TrunkRepository } from "../../src/releases/trunk.ts";
import { removeDir, type TestDaemon, testDaemon } from "../kernel/support.ts";
import { ID, type Installation, installation, stage } from "./support.ts";

const running: TestDaemon[] = [];
const made: Installation[] = [];
afterEach(async () => {
  for (const test of running.splice(0)) await test.stop();
  for (const at of made.splice(0)) removeDir({ dir: at.dir, dataDir: at.dataDir, workspaces: [] });
});

const WINDOW = { client: "test", connection: 1, principal: { kind: "window", connection: 1 } } as const;
const OTHER = "// other daemon code";
const NEW = "b".repeat(64);
const NEWER = "c".repeat(64);

/** A trunk that says nothing: these tests are about the installed command alone. */
const silent: TrunkRepository = {
  head: async () => ({ kind: "unreachable", detail: "not asked here" }),
  checkout: async () => undefined,
  subject: async () => "",
};

interface Options {
  /** The installation to start on; a new one by default. */
  readonly at?: Installation;
  /** What the launcher started; the installation by default. */
  readonly release?: string | null;
  /** The unit's word on the installed command; none by default. */
  readonly installed?: string | undefined;
  readonly service?: boolean;
  /** What `installation.json` says of installed commands, by host. */
  readonly manifest?: Record<string, string>;
  /** The state on disk before the daemon starts. */
  readonly state?: State;
  /** Whether the daemon has a way to be started again as the installed version; it has by default. */
  readonly relaunch?: boolean;
}

/** A daemon of an installation, beside an installed command that `command` stands in for. */
async function start(options: Options = {}) {
  const at = options.at ?? installation();
  if (options.at === undefined) made.push(at);
  const configDir = join(at.dir, "config");
  mkdirSync(configDir, { recursive: true });
  writeFileSync(
    join(configDir, MANIFEST),
    JSON.stringify({ version: 1, trunk: { url: "/nowhere.git", ref: "main" }, installed: options.manifest ?? {} }),
  );
  if (options.state !== undefined) writeState(at.dataDir, options.state);

  const clock = new ManualClock(0);
  const work = { runs: false };
  const lines: string[] = [];
  /** What the installed command answers, and which command was asked. */
  const command = {
    target: "/store/new/bin/omfp" as string | undefined,
    digest: NEW as string | undefined,
    asked: [] as string[],
  };
  const counts = { restarts: 0, relaunches: 0 };
  let k: KernelContext | undefined;
  const probe: Feature = {
    install: (kernel) => {
      k = kernel;
      kernel.busy.add(() => work.runs);
    },
  };
  const base = await treeDigest(at.ui);
  const test = await testDaemon(
    {
      clock,
      idleTimeoutMs: 0,
      webDir: at.web,
      configDir,
      features: [probe],
      log: (line) => lines.push(line),
      releases: {
        launched: { baseUi: at.ui, baseWeb: at.web, base, release: options.release ?? null },
        restart: () => counts.restarts++,
        ...(options.relaunch === false ? {} : { relaunch: () => counts.relaunches++ }),
        following: {
          own: true,
          trunk: () => silent,
          ...("installed" in options ? {} : { installed: "/profile/bin/omfp" }),
          ...(options.installed === undefined ? {} : { installed: options.installed }),
          service: options.service ?? true,
          hostname: "Rack.local",
          probe: {
            resolve: async (asked) => {
              command.asked.push(asked);
              return command.target;
            },
            base: async () => command.digest,
          },
        },
      },
    },
    { dir: at.dir, dataDir: at.dataDir, workspaces: [] },
  );
  running.push(test);
  return {
    at,
    base,
    clock,
    work,
    lines,
    command,
    counts,
    test,
    call: (method: string, params: unknown = {}) => k?.methods.call(method, params, WINDOW),
    /** One look, as the clock would start it. */
    look: () => k?.methods.call("releases.follow", {}, WINDOW),
    pending: () => k?.index.state.release?.pending,
    installedLines: () => lines.filter((line) => /install/.test(line)),
  };
}

// spec: DMN-2141, PRT-755
test("another installed version waits for the running work, then the daemon ends for its service to start it", async () => {
  const daemon = await start();
  expect(daemon.pending()).toBeNull();
  daemon.work.runs = true;
  await daemon.look();
  expect(daemon.command.asked).toEqual(["/profile/bin/omfp"]);
  // A window words a pending update without a title as the installed version.
  expect(daemon.pending()).toEqual({ title: null });
  expect(daemon.installedLines()).toEqual([
    "releases: another installation is installed (bbbbbbbb at /store/new/bin/omfp); it starts when nothing is running",
  ]);
  daemon.clock.advance(20_000);
  expect(daemon.counts).toEqual({ restarts: 0, relaunches: 0 });
  expect(readLeft(daemon.at.dataDir)).toBeNull();

  daemon.work.runs = false;
  daemon.clock.advance(2_000);
  expect(daemon.counts).toEqual({ restarts: 0, relaunches: 1 });
  expect(readLeft(daemon.at.dataDir)).toEqual({
    target: "/store/new/bin/omfp",
    digest: NEW,
    at: new Date(daemon.clock.now()).toISOString(),
  });
  expect(daemon.lines.at(-1)).toBe("releases: leaving for the installed version bbbbbbbb at /store/new/bin/omfp");

  // While it ends it is not asked to end again, and it does not mistake its own note for a failed leave.
  const said = daemon.lines.length;
  await daemon.look();
  daemon.clock.advance(10_000);
  expect(await daemon.call("releases.list")).toMatchObject({ installation: { pending: true, problem: null } });
  await stage(daemon.at, ID(1), "one");
  await daemon.call("releases.apply", { id: ID(1) });
  daemon.clock.advance(10_000);
  expect(daemon.counts).toEqual({ restarts: 0, relaunches: 1 });
  expect(daemon.lines.slice(said).filter((line) => /install/.test(line))).toEqual([]);
});

// spec: DMN-2141, PRT-757
test("a daemon with no way to be started as the installed version says so and stays", async () => {
  const daemon = await start({ relaunch: false });
  const problem =
    "Another installation is installed (bbbbbbbb at /store/new/bin/omfp), but this daemon has no way to be started as it. Nothing is adopted.";
  expect(await daemon.look()).toMatchObject({
    installation: { launched: daemon.base, installed: null, pending: false, problem },
  });
  await daemon.look();
  expect(daemon.pending()).toBeNull();
  expect(daemon.installedLines()).toEqual([`releases: ${problem}`]);
  daemon.clock.advance(10_000);
  expect(daemon.counts).toEqual({ restarts: 0, relaunches: 0 });
});

// spec: DMN-2141
test("the installed version that runs is nothing to wait for, and a command that cannot say is never adopted", async () => {
  const daemon = await start();
  daemon.command.digest = daemon.base;
  await daemon.look();
  expect(daemon.pending()).toBeNull();
  daemon.command.digest = undefined;
  await daemon.look();
  await daemon.look();
  expect(daemon.pending()).toBeNull();
  expect(daemon.installedLines()).toEqual([
    "releases: The installed command /profile/bin/omfp did not say which installation it is (`evolve --base`), so nothing is adopted. It may be older than this daemon.",
  ]);
  daemon.command.target = undefined;
  await daemon.look();
  expect(daemon.lines.at(-1)).toBe(
    "releases: The installed command /profile/bin/omfp leads nowhere, so nothing is adopted.",
  );
  daemon.clock.advance(60_000);
  expect(daemon.counts).toEqual({ restarts: 0, relaunches: 0 });
});

// spec: DMN-2141
test("a daemon that no service starts again does not leave", async () => {
  const daemon = await start({ service: false });
  await daemon.look();
  await daemon.look();
  expect(daemon.pending()).toBeNull();
  expect(daemon.command.asked).toEqual([]);
  expect(daemon.installedLines()).toEqual([
    "releases: This daemon is not run as a service, so nothing would start the installed command /profile/bin/omfp in its place. Nothing is adopted.",
  ]);
  daemon.clock.advance(60_000);
  expect(daemon.counts).toEqual({ restarts: 0, relaunches: 0 });
});

// spec: DMN-2141
test("the daemon does not leave while the release that runs is on trial", async () => {
  const at = installation();
  made.push(at);
  await stage(at, ID(1), "one", OTHER);
  const daemon = await start({ at, release: ID(1), state: { ...NO_RELEASE, current: ID(1), trial: true } });
  await daemon.look();
  expect(daemon.pending()).toEqual({ title: null });
  daemon.clock.advance(10_000);
  expect(daemon.counts.relaunches).toBe(0);
  // A window asking for the restart is told why not yet.
  await expect(daemon.call("releases.restart")).rejects.toMatchObject({
    code: "conflict",
    message:
      "The release that runs is still on trial. The installed version starts once it is trusted and nothing runs.",
  });
  daemon.clock.advance(TRIAL_MS - 10_000 - 1);
  expect(daemon.counts.relaunches).toBe(0);
  expect(readState(at.dataDir).trial).toBe(true);
  daemon.clock.advance(1);
  expect(readState(at.dataDir).trial).toBe(false);
  // The look the clock started at thirty seconds has long ended; the next idle check leaves.
  await daemon.look();
  daemon.clock.advance(2_000);
  expect(daemon.counts).toEqual({ restarts: 0, relaunches: 1 });
});

// spec: DMN-2141
test("the installed version comes before a release that waits, and a window's restart leaves at once", async () => {
  const at = installation();
  made.push(at);
  await stage(at, ID(1), "one", OTHER);
  const daemon = await start({ at });
  daemon.work.runs = true;
  await daemon.look();
  expect(await daemon.call("releases.apply", { id: ID(1) })).toMatchObject({ current: ID(1), waiting: true });
  // The release is what a window is told of first.
  expect(daemon.pending()).toEqual({ title: "one" });
  await daemon.call("releases.restart");
  daemon.clock.advance(1);
  expect(daemon.counts).toEqual({ restarts: 0, relaunches: 1 });

  const idle = await start();
  idle.work.runs = true;
  await idle.look();
  await idle.call("releases.restart");
  idle.clock.advance(1);
  expect(idle.counts).toEqual({ restarts: 0, relaunches: 1 });
  const none = await start();
  await expect(none.call("releases.restart")).rejects.toMatchObject({
    code: "conflict",
    message: "No update waits for a restart.",
  });
});

// spec: DMN-2141
test("the unit's word on the installed command wins over the manifest's, which serves where the unit says none", async () => {
  const both = await start({ installed: "/unit/bin/omfp", manifest: { rack: "/manifest/bin/omfp" } });
  await both.look();
  expect(both.command.asked).toEqual(["/unit/bin/omfp"]);

  const manifest = await start({
    installed: undefined,
    manifest: { rack: "/manifest/bin/omfp", other: "/other/omfp" },
  });
  await manifest.look();
  expect(manifest.command.asked).toEqual(["/manifest/bin/omfp"]);
  expect(manifest.pending()).toEqual({ title: null });

  const neither = await start({ installed: undefined, manifest: { other: "/other/omfp" } });
  await neither.look();
  expect(neither.command.asked).toEqual([]);
  expect(neither.pending()).toBeNull();
  expect(neither.installedLines()).toEqual([]);
});

// spec: DMN-2142
test("two starts in a row: a daemon that left and was started as itself again stays until the command changes", async () => {
  const at = installation();
  made.push(at);
  const first = await start({ at });
  await first.look();
  first.clock.advance(2_000);
  expect(first.counts.relaunches).toBe(1);
  const left = readLeft(at.dataDir);
  expect(left).toMatchObject({ target: "/store/new/bin/omfp", digest: NEW });
  await first.test.stop();
  running.splice(running.indexOf(first.test), 1);

  // The service started the same installation again, and the installed command says what it said.
  const second = await start({ at });
  await second.look();
  expect(second.pending()).toBeNull();
  const stuck = `releases: The service starts another installation than the one the installed command names. /profile/bin/omfp leads to /store/new/bin/omfp and names ${NEW}. This daemon left for it at ${left?.at} and was started as ${second.base} again, so it stays. Check which command the service starts.`;
  expect(second.installedLines()).toEqual([stuck]);
  for (let looks = 0; looks < 3; looks++) {
    second.clock.advance(300_000);
    await second.look();
  }
  expect(second.counts).toEqual({ restarts: 0, relaunches: 0 });
  expect(second.installedLines()).toEqual([stuck]);
  expect(readLeft(at.dataDir)).toEqual(left);
  await expect(second.call("releases.restart")).rejects.toMatchObject({ code: "conflict" });

  // The command names another installation now: that one is worth leaving for, once.
  Object.assign(second.command, { target: "/store/newer/bin/omfp", digest: NEWER });
  await second.look();
  expect(second.pending()).toEqual({ title: null });
  second.clock.advance(2_000);
  expect(second.counts.relaunches).toBe(1);
  expect(readLeft(at.dataDir)).toMatchObject({ target: "/store/newer/bin/omfp", digest: NEWER });
  await second.test.stop();
  running.splice(running.indexOf(second.test), 1);

  // Started as what the command names: nothing waits, and the note is gone.
  const third = await start({ at });
  third.command.target = "/store/newer/bin/omfp";
  third.command.digest = third.base;
  await third.look();
  expect(third.pending()).toBeNull();
  expect(readLeft(at.dataDir)).toBeNull();
  expect(third.installedLines()).toEqual([]);
});

// spec: PRT-757
test("`releases.list` says what the installed version is to the daemon that runs", async () => {
  const at = installation();
  made.push(at);
  const daemon = await start({ at });
  // Before the first look nothing was asked.
  expect("installation" in ((await daemon.call("releases.list")) as object)).toBe(false);
  const found = { launched: daemon.base, installed: NEW, pending: true, problem: null };
  expect(await daemon.look()).toMatchObject({ installation: found });

  daemon.command.digest = daemon.base;
  expect(await daemon.look()).toMatchObject({ installation: { ...found, installed: daemon.base, pending: false } });
  daemon.command.digest = undefined;
  expect(await daemon.look()).toMatchObject({
    installation: {
      launched: daemon.base,
      installed: null,
      pending: false,
      problem:
        "The installed command /profile/bin/omfp did not say which installation it is (`evolve --base`), so nothing is adopted. It may be older than this daemon.",
    },
  });

  // It leaves for another one, is started as itself again, and says so for as long as that holds.
  daemon.command.digest = NEW;
  await daemon.look();
  daemon.clock.advance(2_000);
  expect(daemon.counts.relaunches).toBe(1);
  await daemon.test.stop();
  running.splice(running.indexOf(daemon.test), 1);
  const again = await start({ at });
  const stuck = (await again.look()) as { installation: { installed: string; pending: boolean; problem: string } };
  expect(stuck.installation).toMatchObject({ launched: again.base, installed: NEW, pending: false });
  expect(stuck.installation.problem).toStartWith(
    `The service starts another installation than the one the installed command names. /profile/bin/omfp leads to /store/new/bin/omfp and names ${NEW}.`,
  );
  expect(stuck.installation.problem).toContain(`was started as ${again.base} again, so it stays.`);

  const unnamed = await start({ installed: undefined });
  expect("installation" in ((await unnamed.look()) as object)).toBe(false);
  const unserved = await start({ service: false });
  expect(await unserved.look()).toMatchObject({
    installation: {
      installed: null,
      pending: false,
      problem:
        "This daemon is not run as a service, so nothing would start the installed command /profile/bin/omfp in its place. Nothing is adopted.",
    },
  });
});
