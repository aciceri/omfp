// A real daemon over a made-up installation that names a trunk on this machine's files: real git, the manual clock,
// and a stand-in for the minute of work that makes a release.

import { afterEach, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ManualClock } from "../../src/features/jobs/clock.ts";
import { FIRST_LOOK_MS, LOOK_MS } from "../../src/features/releases.ts";
import type { Feature } from "../../src/index.ts";
import type { KernelContext } from "../../src/kernel/context.ts";
import { type evolve, NotReleased } from "../../src/releases/evolve.ts";
import { readFollowed } from "../../src/releases/follow.ts";
import { MANIFEST } from "../../src/releases/installation.ts";
import {
  type Release,
  readRelease,
  readState,
  releaseDir,
  releaseId,
  releaseUi,
  releaseWeb,
  type Source,
} from "../../src/releases/store.ts";
import { logicDigest, treeDigest } from "../../src/releases/tree.ts";
import type { TrunkRepository } from "../../src/releases/trunk.ts";
import { removeDir, type TestDaemon, testDaemon, within } from "../kernel/support.ts";
import { clone, commit, git, push, trunk } from "./repo.ts";
import { type Installation, installation, page } from "./support.ts";

const running: TestDaemon[] = [];
const made: string[] = [];
afterEach(async () => {
  for (const test of running.splice(0)) {
    await test.stop();
    removeDir(test);
  }
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const WINDOW = { client: "test", connection: 1, principal: { kind: "window", connection: 1 } } as const;
const HOUR = 3_600_000;

/** A release of the program in `source`, staged the way `evolve` leaves one. */
async function staged(
  at: Installation,
  source: string,
  title: string,
  when: number,
  origin?: Source,
): Promise<Release> {
  const digest = await treeDigest(join(source, "ui"));
  const id = releaseId(new Date(when), digest);
  cpSync(join(source, "ui"), releaseUi(at.dataDir, id), { recursive: true });
  page(releaseWeb(at.dataDir, id), title);
  const release: Release = {
    id,
    title,
    createdAt: new Date(when).toISOString(),
    base: await treeDigest(at.ui),
    logic: await logicDigest(releaseUi(at.dataDir, id)),
    ...(origin === undefined ? {} : { source: origin }),
  };
  writeFileSync(join(releaseDir(at.dataDir, id), "release.json"), JSON.stringify(release));
  return release;
}

/** An installation whose config folder names a trunk, and a daemon of it. */
async function start(options: { own?: boolean; manifest?: string | null; trunk?: TrunkRepository } = {}) {
  const at = installation();
  const from = trunk();
  made.push(from.dir);
  // The trunk's head: what is installed, with other windows. Its daemon code is the installed one.
  rmSync(join(from.checkout, "ui"), { recursive: true });
  cpSync(at.ui, join(from.checkout, "ui"), { recursive: true });
  commit(from.checkout, { "ui/packages/app/src/first.ts": "// the trunk's windows" }, "the trunk's windows");
  push(from.checkout);
  const configDir = join(at.dir, "config");
  mkdirSync(configDir);
  const named = JSON.stringify({ version: 1, trunk: { url: from.url, ref: "main" } });
  if (options.manifest !== null) writeFileSync(join(configDir, MANIFEST), options.manifest ?? named);

  const clock = new ManualClock(0);
  const work = { runs: false };
  const lines: string[] = [];
  const waiting = new Set<() => void>();
  /** What making a release does: what `fails` throws, else a staged release. `gate` holds it back. */
  const making = {
    titles: [] as string[],
    fails: undefined as Error | undefined,
    gate: Promise.resolve(),
    started: Promise.withResolvers<void>(),
  };
  const make: typeof evolve = async ({ source, title, origin }) => {
    making.titles.push(title);
    making.started.resolve();
    await making.gate;
    if (making.fails !== undefined) throw making.fails;
    return staged(at, source, title, clock.now(), origin);
  };
  let restarts = 0;
  let k: KernelContext | undefined;
  const probe: Feature = {
    install: (kernel) => {
      k = kernel;
      kernel.busy.add(() => work.runs);
    },
  };
  const test = await testDaemon(
    {
      clock,
      idleTimeoutMs: 0,
      webDir: at.web,
      configDir,
      features: [probe],
      log: (line) => {
        lines.push(line);
        for (const wake of waiting) wake();
      },
      releases: {
        launched: { baseUi: at.ui, baseWeb: at.web, base: await treeDigest(at.ui), release: null },
        restart: () => restarts++,
        following: {
          own: options.own ?? true,
          evolve: make,
          ...(options.trunk === undefined ? {} : { trunk: () => options.trunk as TrunkRepository }),
        },
      },
    },
    { dir: at.dir, dataDir: at.dataDir, workspaces: [] },
  );
  running.push(test);

  /** The first log line of the trunk's follower after the `after` lines seen so far. */
  const said = (pattern: RegExp, after = 0): Promise<string> => {
    const wait = async () => {
      for (;;) {
        const line = lines.slice(after).find((candidate) => pattern.test(candidate));
        if (line !== undefined) return line;
        await new Promise<void>((resolve) => {
          const wake = () => {
            waiting.delete(wake);
            resolve();
          };
          waiting.add(wake);
        });
      }
    };
    return within(`a log line like ${pattern}`, wait(), () => lines.join("\n"));
  };
  return {
    at,
    from,
    configDir,
    clock,
    work,
    making,
    lines,
    said,
    restarts: () => restarts,
    call: (method: string, params: unknown = {}) => k?.methods.call(method, params, WINDOW),
    state: () => readState(at.dataDir),
    followed: () => readFollowed(at.dataDir),
    /** Lands `files` on the trunk from another checkout; answers the commit. */
    land(files: Record<string, string>, message: string): string {
      const other = existsSync(join(from.dir, "other")) ? join(from.dir, "other") : clone(from, "other");
      git(other, "pull", "--quiet", "--ff-only", "origin", "main");
      const landed = commit(other, files, message);
      push(other);
      return landed;
    },
  };
}

const WINDOWS_ONLY = { "ui/packages/app/src/new.ts": "// a change to the windows" };
const DAEMON = { "ui/packages/daemon/src/main.ts": "// a change to the daemon" };

// spec: DMN-2137
test("thirty seconds after its start the daemon takes the trunk's head, and again once the trunk has moved", async () => {
  const daemon = await start();
  const first = git(daemon.from.checkout, "rev-parse", "HEAD");
  daemon.clock.advance(FIRST_LOOK_MS - 1);
  expect(daemon.making.titles).toEqual([]);
  daemon.clock.advance(1);
  const told = await daemon.said(/the trunk .* is at/);
  const one = daemon.state().current ?? "";
  expect(told).toBe(`releases: the trunk ${daemon.from.url} main is at ${first.slice(0, 8)}: release ${one} holds it`);
  expect(daemon.making.titles).toEqual([`the trunk's windows (${first.slice(0, 8)})`]);
  expect(readRelease(daemon.at.dataDir, one)).toMatchObject({
    title: `the trunk's windows (${first.slice(0, 8)})`,
    source: { commit: first, landed: true },
  });
  expect(daemon.followed()).toMatchObject({ head: first, outcome: { kind: "applied", release: one } });
  expect(daemon.restarts()).toBe(0);

  // Five minutes later the trunk is where it was: nothing is made.
  daemon.clock.advance(LOOK_MS);
  await daemon.call("releases.follow");
  expect(daemon.making.titles).toHaveLength(1);

  const second = daemon.land(WINDOWS_ONLY, "new windows");
  const seen = daemon.lines.length;
  daemon.clock.advance(LOOK_MS);
  await daemon.said(/the trunk .* is at/, seen);
  const two = daemon.state().current ?? "";
  expect(two).not.toBe(one);
  expect(daemon.state()).toMatchObject({ current: two, previous: one, trial: false });
  expect(daemon.followed()).toMatchObject({ head: second, outcome: { kind: "applied", release: two } });
});

// spec: DMN-2140
test("a head that is the installation's own program runs the installed version, and a kept release is reused", async () => {
  const daemon = await start();
  // The trunk holds exactly what is installed.
  rmSync(join(daemon.from.checkout, "ui/packages/app/src/first.ts"));
  const installed = commit(daemon.from.checkout, {}, "what is installed");
  push(daemon.from.checkout);
  expect(await daemon.call("releases.follow")).toMatchObject({ current: null, waiting: false });
  expect(daemon.making.titles).toEqual([]);
  expect(daemon.followed()).toMatchObject({ head: installed, outcome: { kind: "installation" } });
  expect(daemon.lines.at(-1)).toBe(
    `releases: the trunk ${daemon.from.url} main is at ${installed.slice(0, 8)}: the installed version is it`,
  );

  // Somebody made a release of a commit by hand; the trunk then moves to that very commit.
  const head = commit(daemon.from.checkout, WINDOWS_ONLY, "new windows");
  const kept = await staged(daemon.at, daemon.from.checkout, "by hand", 1_000);
  push(daemon.from.checkout);
  expect(await daemon.call("releases.follow")).toMatchObject({ current: kept.id });
  expect(daemon.making.titles).toEqual([]);
  expect(daemon.followed()).toMatchObject({ head, outcome: { kind: "applied", release: kept.id } });
});

// spec: DMN-2137
test("a head with other daemon code waits for the running work like any release", async () => {
  const daemon = await start();
  daemon.work.runs = true;
  daemon.land(DAEMON, "another daemon");
  expect(await daemon.call("releases.follow")).toMatchObject({ waiting: true });
  daemon.clock.advance(60_000);
  expect(daemon.restarts()).toBe(0);
  daemon.work.runs = false;
  // The look the clock started meanwhile is work too: the restart waits for it.
  daemon.clock.advance(2_000);
  expect(daemon.restarts()).toBe(0);
  await daemon.call("releases.follow");
  daemon.clock.advance(2_000);
  expect(daemon.restarts()).toBe(1);
  expect(daemon.state()).toMatchObject({ trial: true });
});

// spec: DMN-2138
test("a head that makes no release is said once and left until the trunk moves", async () => {
  const daemon = await start();
  const head = git(daemon.from.checkout, "rev-parse", "HEAD");
  daemon.making.fails = new NotReleased(
    "These sources need other dependencies than the ones installed. Nothing changed.",
  );
  expect(await daemon.call("releases.follow")).toMatchObject({ current: null });
  expect(daemon.followed()).toMatchObject({
    head,
    outcome: {
      kind: "blocked",
      reason: "These sources need other dependencies than the ones installed. Nothing changed.",
    },
  });
  const told = `releases: the trunk ${daemon.from.url} main is at ${head.slice(0, 8)}: it makes no release here. These sources need other dependencies than the ones installed. Nothing changed.`;
  expect(daemon.lines.filter((line) => line.startsWith("releases: the trunk"))).toEqual([told]);
  for (let looks = 0; looks < 3; looks++) {
    daemon.clock.advance(LOOK_MS);
    await daemon.call("releases.follow");
  }
  expect(daemon.making.titles).toHaveLength(1);
  expect(daemon.lines.filter((line) => line.startsWith("releases: the trunk"))).toEqual([told]);

  daemon.making.fails = undefined;
  daemon.land(WINDOWS_ONLY, "new windows");
  expect(await daemon.call("releases.follow")).toMatchObject({ current: expect.any(String) });
  expect(daemon.making.titles).toHaveLength(2);
});

// spec: DMN-2138
test("a failure nobody classified is tried three times for one head, then left", async () => {
  const daemon = await start();
  daemon.making.fails = new Error("the disk is full");
  for (let looks = 1; looks <= 5; looks++) {
    await daemon.call("releases.follow");
    expect(daemon.followed()?.outcome).toEqual({
      kind: "failed",
      reason: "the disk is full",
      attempts: Math.min(looks, 3),
    });
  }
  expect(daemon.making.titles).toHaveLength(3);
  expect(daemon.lines.filter((line) => line.includes("failed"))).toEqual([
    expect.stringContaining("try 1 of 3 failed. the disk is full"),
    expect.stringContaining("try 2 of 3 failed. the disk is full"),
    expect.stringContaining("try 3 of 3 failed. the disk is full"),
  ]);
  expect(daemon.state().current).toBeNull();
});

// spec: DMN-2138
test("a trunk that cannot be read changes nothing, is said once, and is asked again", async () => {
  const daemon = await start();
  await daemon.call("releases.follow");
  const before = { state: daemon.state(), followed: daemon.followed(), made: daemon.making.titles.length };
  const hidden = `${daemon.from.url}.hidden`;
  cpSync(daemon.from.url, hidden, { recursive: true });
  rmSync(daemon.from.url, { recursive: true });
  await daemon.call("releases.follow");
  await daemon.call("releases.follow");
  expect({ state: daemon.state(), followed: daemon.followed(), made: daemon.making.titles.length }).toEqual(before);
  const unread = daemon.lines.filter((line) => line.includes("could not be read"));
  expect(unread).toHaveLength(1);
  expect(unread[0]).toStartWith(`releases: the trunk ${daemon.from.url} main could not be read, nothing changed:`);

  cpSync(hidden, daemon.from.url, { recursive: true });
  daemon.land(WINDOWS_ONLY, "new windows");
  expect(await daemon.call("releases.follow")).not.toMatchObject({ current: before.state.current });
});

// spec: DMN-2139
test("an undo stays until the trunk moves", async () => {
  const daemon = await start();
  await daemon.call("releases.follow");
  const one = daemon.state().current;
  daemon.land(WINDOWS_ONLY, "new windows");
  await daemon.call("releases.follow");
  const two = daemon.state().current;
  expect(await daemon.call("releases.undo")).toMatchObject({ current: one, previous: two });
  for (let looks = 0; looks < 3; looks++) {
    daemon.clock.advance(LOOK_MS + 24 * HOUR);
    await daemon.call("releases.follow");
  }
  expect(daemon.state().current).toBe(one);
  expect(daemon.making.titles).toHaveLength(2);

  daemon.land({ "ui/packages/app/src/newer.ts": "" }, "newer windows");
  await daemon.call("releases.follow");
  expect(daemon.state().current).not.toBe(one);
  expect(daemon.state().current).not.toBe(two);
});

// spec: DMN-2139
test("a release of code that is on no trunk is taken back when its time is over", async () => {
  const daemon = await start();
  await daemon.call("releases.follow");
  const one = daemon.state().current;
  // A person tries a change that is in no commit of the trunk.
  commit(daemon.from.checkout, { "ui/packages/app/src/trial.ts": "" }, "a trial");
  const mine = git(daemon.from.checkout, "rev-parse", "HEAD");
  const trial = await staged(daemon.at, daemon.from.checkout, "a trial", daemon.clock.now(), {
    commit: mine,
    landed: false,
  });
  await daemon.call("releases.apply", { id: trial.id });

  daemon.clock.advance(4 * HOUR - 1);
  await daemon.call("releases.follow");
  expect(daemon.state().current).toBe(trial.id);
  daemon.clock.advance(1);
  await daemon.call("releases.follow");
  expect(daemon.state().current).toBe(one);
  expect(daemon.lines.at(-1)).toStartWith(`releases: a trial ran its 4 h: back on ${one}, as the trunk`);
  expect(daemon.making.titles).toHaveLength(1);
});

// spec: DMN-2139
test("a trial ends at once when the trunk moves, and at the next look where the manifest gives it no time", async () => {
  const daemon = await start({ manifest: null });
  const named = (trialHours: number) =>
    writeFileSync(
      join(daemon.configDir, MANIFEST),
      JSON.stringify({ version: 1, trunk: { url: daemon.from.url, ref: "main" }, trialHours }),
    );
  named(100);
  await daemon.call("releases.follow");
  const one = daemon.state().current;
  // A folder that is no checkout, edited by hand: a trial without a commit.
  const plain = join(daemon.from.dir, "plain");
  cpSync(join(daemon.from.checkout, "ui"), join(plain, "ui"), { recursive: true });
  writeFileSync(join(plain, "ui/packages/app/index-html.ts"), "// edited");
  const edited = await staged(daemon.at, plain, "edited", daemon.clock.now(), { commit: null, landed: false });
  await daemon.call("releases.apply", { id: edited.id });
  await daemon.call("releases.follow");
  expect(daemon.state().current).toBe(edited.id);

  // The manifest is read at every look: no time left for trials now.
  named(0);
  await daemon.call("releases.follow");
  expect(daemon.state().current).toBe(one);

  named(100);
  await daemon.call("releases.apply", { id: edited.id });
  await daemon.call("releases.follow");
  expect(daemon.state().current).toBe(edited.id);
  daemon.land(WINDOWS_ONLY, "new windows");
  await daemon.call("releases.follow");
  expect(daemon.state().current).not.toBe(edited.id);
  expect(daemon.state().current).not.toBe(one);
});

// spec: DMN-2137
test("a daemon beside the installation's own follows nothing, and neither does one without a manifest", async () => {
  const beside = await start({ own: false });
  beside.clock.advance(FIRST_LOOK_MS + 3 * LOOK_MS);
  await expect(beside.call("releases.follow")).rejects.toMatchObject({
    code: "conflict",
    message: "This daemon follows no trunk: it is not the installation's own daemon.",
  });
  expect(beside.making.titles).toEqual([]);
  expect(existsSync(join(beside.at.dataDir, "releases"))).toBe(false);
  expect(beside.lines.filter((line) => line.startsWith("releases:"))).toEqual([]);

  const unnamed = await start({ manifest: null });
  unnamed.clock.advance(FIRST_LOOK_MS + 3 * LOOK_MS);
  await expect(unnamed.call("releases.follow")).rejects.toMatchObject({
    code: "conflict",
    message: "This installation names no trunk: its config folder holds no installation.json.",
  });
  expect(unnamed.making.titles).toEqual([]);
  expect(await unnamed.call("releases.list")).toMatchObject({ current: null, releases: [] });
});

// spec: DMN-2133
test("a manifest that does not fit is said once, follows nothing and stops nothing", async () => {
  const daemon = await start({ manifest: '{"version": 2}' });
  const problem = `${MANIFEST} is not followed: "version" must be 1 and is 2.`;
  daemon.clock.advance(FIRST_LOOK_MS);
  expect(await daemon.said(/is not followed/)).toBe(`releases: ${problem}`);
  daemon.clock.advance(3 * LOOK_MS);
  await expect(daemon.call("releases.follow")).rejects.toMatchObject({ code: "conflict", message: problem });
  expect(daemon.lines.filter((line) => line.includes("is not followed"))).toHaveLength(1);
  expect(daemon.making.titles).toEqual([]);
  expect(await daemon.call("releases.list")).toMatchObject({ current: null });

  // Corrected, it is followed from the next look on, without a restart.
  writeFileSync(
    join(daemon.configDir, MANIFEST),
    JSON.stringify({ version: 1, trunk: { url: daemon.from.url, ref: "main" } }),
  );
  expect(await daemon.call("releases.follow")).toMatchObject({ current: expect.any(String) });
});

// spec: PRT-754
test("`releases.follow` answers as `releases.list` once the head was dealt with, and joins a look that runs", async () => {
  const daemon = await start();
  const gate = Promise.withResolvers<void>();
  daemon.making.gate = gate.promise;
  daemon.clock.advance(FIRST_LOOK_MS);
  // The timer's look is under way and held; two askers wait for that same look.
  const askers = [daemon.call("releases.follow"), daemon.call("releases.follow")];
  await within("the making of the head's release", daemon.making.started.promise);
  gate.resolve();
  const [first, second] = await Promise.all(askers);
  expect(daemon.making.titles).toHaveLength(1);
  expect(first).toEqual(second);
  expect(first).toEqual(await daemon.call("releases.list"));
  expect(first).toMatchObject({ current: daemon.state().current, waiting: false, problem: null });
});

// spec: PRT-756, PRT-758
test("`releases.list` says how the trunk is followed, and where each release came from", async () => {
  const daemon = await start();
  const head = git(daemon.from.checkout, "rev-parse", "HEAD");
  const following = { kind: "following", url: daemon.from.url, ref: "main" };
  expect(await daemon.call("releases.list")).toMatchObject({
    trunk: { ...following, head: null, at: null, outcome: null, error: null },
  });

  daemon.clock.advance(1_000);
  await daemon.call("releases.follow");
  const one = daemon.state().current ?? "";
  expect(await daemon.call("releases.list")).toMatchObject({
    releases: [{ id: one, source: { commit: head, landed: true } }],
    trunk: {
      ...following,
      head,
      at: "1970-01-01T00:00:01.000Z",
      outcome: { kind: "applied", release: one },
      error: null,
    },
  });

  // A trial beside it says that it is one; a release nobody measured says nothing.
  const plain = join(daemon.from.dir, "plain");
  cpSync(join(daemon.from.checkout, "ui"), join(plain, "ui"), { recursive: true });
  writeFileSync(join(plain, "ui/packages/app/index-html.ts"), "// edited");
  const trial = await staged(daemon.at, plain, "a trial", 2_000, { commit: null, landed: false });
  writeFileSync(join(plain, "ui/packages/app/index-html.ts"), "// edited again");
  const unmeasured = await staged(daemon.at, plain, "unmeasured", 3_000);
  const listed = (await daemon.call("releases.list")) as { releases: { id: string; source?: unknown }[] };
  expect(listed.releases.find(({ id }) => id === trial.id)?.source).toEqual({ commit: null, landed: false });
  const bare = listed.releases.find(({ id }) => id === unmeasured.id);
  expect(bare !== undefined && "source" in bare).toBe(false);

  // The trunk goes away: the last head stays what it was, and the reason is told until the trunk answers again.
  const hidden = `${daemon.from.url}.hidden`;
  cpSync(daemon.from.url, hidden, { recursive: true });
  rmSync(daemon.from.url, { recursive: true });
  const unread = (await daemon.call("releases.follow")) as { trunk: { head: string; error: string } };
  expect(unread.trunk.head).toBe(head);
  expect(unread.trunk.error).toContain("trunk.git");
  cpSync(hidden, daemon.from.url, { recursive: true });
  expect(await daemon.call("releases.follow")).toMatchObject({ trunk: { head, error: null } });
});

// spec: PRT-756
test("`releases.list` tells a head that makes no release, one that fails, and a manifest that does not fit", async () => {
  const daemon = await start();
  daemon.making.fails = new NotReleased("These sources need other dependencies.");
  expect(await daemon.call("releases.follow")).toMatchObject({
    trunk: { kind: "following", outcome: { kind: "blocked", reason: "These sources need other dependencies." } },
  });
  daemon.land(WINDOWS_ONLY, "new windows");
  daemon.making.fails = new Error("the disk is full");
  await daemon.call("releases.follow");
  expect(await daemon.call("releases.follow")).toMatchObject({
    trunk: { kind: "following", outcome: { kind: "failed", reason: "the disk is full", attempts: 2 } },
  });

  writeFileSync(join(daemon.configDir, MANIFEST), "{");
  expect(await daemon.call("releases.list")).toMatchObject({
    trunk: { kind: "misconfigured", problem: `${MANIFEST} is not followed: it is not valid JSON.` },
  });

  for (const silent of [await start({ own: false }), await start({ manifest: null })]) {
    const listed = (await silent.call("releases.list")) as object;
    expect("trunk" in listed).toBe(false);
    expect("installation" in listed).toBe(false);
  }
});

// spec: PRT-756
test("the trunk's address is told without the name and password it holds", async () => {
  const never: TrunkRepository = {
    head: async () => ({ kind: "unreachable", detail: "not asked here" }),
    checkout: async () => undefined,
    subject: async () => "",
  };
  const manifest = JSON.stringify({
    version: 1,
    trunk: { url: "https://someone:hunter2@example.com/omfp.git", ref: "main" },
  });
  const daemon = await start({ manifest, trunk: never });
  const listed = await daemon.call("releases.follow");
  expect(listed).toMatchObject({ trunk: { url: "https://example.com/omfp.git", error: "not asked here" } });
  expect(JSON.stringify(listed)).not.toContain("hunter2");
  expect(daemon.lines.join("\n")).not.toContain("hunter2");
  expect(daemon.lines.at(-1)).toBe(
    "releases: the trunk https://example.com/omfp.git main could not be read, nothing changed: not asked here",
  );
});
