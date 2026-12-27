// The releases feature in a real daemon over a made-up installation: windows swapped live, restarts that wait, undo.

import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { ManualClock } from "../../src/features/jobs/clock.ts";
import { TRIAL_MS } from "../../src/features/releases.ts";
import type { Feature } from "../../src/index.ts";
import type { KernelContext } from "../../src/kernel/context.ts";
import { CONNECTION_ONLY } from "../../src/kernel/principals.ts";
import { NO_RELEASE, readState, releaseDir, type State, writeState } from "../../src/releases/store.ts";
import { treeDigest } from "../../src/releases/tree.ts";
import { RpcFailure } from "../../src/rpc.ts";
import { client, removeDir, type TestDaemon, testDaemon, until } from "../kernel/support.ts";
import { ID, type Installation, installation, markOf, stage } from "./support.ts";

const running: TestDaemon[] = [];
afterEach(async () => {
  for (const test of running.splice(0)) {
    await test.stop();
    removeDir(test);
  }
});

const OTHER = "// other daemon code";
const WINDOW = { client: "test", connection: 1, principal: { kind: "window", connection: 1 } } as const;

/** A daemon of `at` as its launcher starts it on `release`, with work the test turns on and off. */
async function start(at: Installation, release: string | null = null) {
  const clock = new ManualClock(0);
  const work = { runs: false };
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
      features: [probe],
      releases: {
        launched: { baseUi: at.ui, baseWeb: at.web, base: await treeDigest(at.ui), release },
        restart: () => restarts++,
      },
    },
    { dir: at.dir, dataDir: at.dataDir, workspaces: [] },
  );
  running.push(test);
  const base = `http://127.0.0.1:${test.daemon.port}`;
  return {
    clock,
    work,
    test,
    restarts: () => restarts,
    call: (method: string, params: unknown = {}) => k?.methods.call(method, params, WINDOW),
    release: () => k?.index.state.release,
    get: async (path: string) => (await fetch(`${base}${path}`)).text(),
  };
}

// spec: DMN-1852, PRT-670, PRT-671
test("new windows are served at once, with the older files and the page before still there", async () => {
  const at = installation();
  await stage(at, ID(1), "one");
  const daemon = await start(at);
  const window = client(daemon.test.daemon);
  window.subscribe("index");
  await until(window, "the installed page's mark", (model) => model.index.release?.web === markOf("installed"));

  expect(await daemon.call("releases.apply", { id: ID(1) })).toEqual({
    releases: [{ id: ID(1), title: "one", createdAt: "2026-12-25T00:00:00.000Z" }],
    current: ID(1),
    previous: null,
    waiting: false,
    problem: null,
  });
  await until(window, "the new page's mark", (model) => model.index.release?.web === markOf("one"));
  window.close();
  expect(await daemon.get("/")).toEndWith("one");
  expect(await daemon.get("/?previous")).toEndWith("installed");
  expect(await daemon.get("/chunk-installed.js")).toBe("installed");
  expect(daemon.restarts()).toBe(0);

  await daemon.call("releases.undo");
  expect(await daemon.get("/")).toEndWith("installed");
  await daemon.call("releases.undo");
  expect(await daemon.get("/")).toEndWith("one");
});

// spec: DMN-1853, PRT-670
test("other daemon code waits for the running work, then restarts on trial", async () => {
  const at = installation();
  await stage(at, ID(1), "one", OTHER);
  const daemon = await start(at);
  daemon.work.runs = true;
  expect(await daemon.call("releases.apply", { id: ID(1) })).toMatchObject({ current: ID(1), waiting: true });
  expect(daemon.release()).toEqual({ web: markOf("installed"), pending: { title: "one" } });
  expect(await daemon.get("/")).toEndWith("installed");
  daemon.clock.advance(60_000);
  expect(daemon.restarts()).toBe(0);
  daemon.work.runs = false;
  daemon.clock.advance(2_000);
  expect(daemon.restarts()).toBe(1);
  expect(readState(at.dataDir)).toMatchObject({ current: ID(1), previous: null, trial: true });
});

// spec: DMN-1853, PRT-671
test("a waiting update restarts at once when asked, and an undo calls it off", async () => {
  const at = installation();
  await stage(at, ID(1), "one", OTHER);
  await stage(at, ID(2), "two", `${OTHER}, again`);
  const daemon = await start(at);
  daemon.work.runs = true;
  await expect(daemon.call("releases.restart")).rejects.toMatchObject({ code: "conflict" });
  await expect(daemon.call("releases.undo")).rejects.toMatchObject({ code: "conflict" });
  await daemon.call("releases.apply", { id: ID(1) });
  expect(await daemon.call("releases.undo")).toMatchObject({ current: null, previous: null, waiting: false });
  daemon.work.runs = false;
  daemon.clock.advance(10_000);
  expect(daemon.restarts()).toBe(0);

  daemon.work.runs = true;
  await daemon.call("releases.apply", { id: ID(1) });
  // The one that never ran is not where an undo goes.
  expect(await daemon.call("releases.apply", { id: ID(2) })).toMatchObject({ current: ID(2), previous: null });
  await daemon.call("releases.restart");
  daemon.clock.advance(1);
  expect(daemon.restarts()).toBe(1);
});

// spec: DMN-1854
test("a release that ran for a minute is trusted", async () => {
  const at = installation();
  await stage(at, ID(1), "one", OTHER);
  writeState(at.dataDir, { ...NO_RELEASE, current: ID(1), trial: true });
  const daemon = await start(at, ID(1));
  daemon.clock.advance(TRIAL_MS - 1);
  expect(readState(at.dataDir).trial).toBe(true);
  daemon.clock.advance(1);
  expect(readState(at.dataDir).trial).toBe(false);
});

// spec: DMN-1855, PRT-671
test("a new installation starts over and keeps older releases out", async () => {
  const at = installation();
  await stage(at, ID(1), "one", OTHER, "another installation");
  writeState(at.dataDir, { ...NO_RELEASE, current: ID(1) });
  const daemon = await start(at);
  expect(await daemon.call("releases.list")).toMatchObject({ releases: [], current: null });
  await expect(daemon.call("releases.apply", { id: ID(1) })).rejects.toMatchObject({ code: "conflict" });
  await expect(daemon.call("releases.apply", { id: "../../etc" })).rejects.toMatchObject({ code: "not_found" });
});

// spec: DMN-1856
test("the releases in use and the five newest others are kept", async () => {
  const at = installation();
  for (let n = 1; n <= 8; n++) await stage(at, ID(n), `r${n}`);
  const state: State = { ...NO_RELEASE, current: ID(1) };
  writeState(at.dataDir, state);
  const daemon = await start(at, ID(1));
  await daemon.call("releases.apply", { id: ID(2) });
  const kept = [1, 2, 3, 4, 5, 6, 7, 8].filter((n) => existsSync(releaseDir(at.dataDir, ID(n))));
  expect(kept).toEqual([1, 2, 4, 5, 6, 7, 8]);
});

// spec: DMN-1857, PRT-671
test("only windows change the version, and a daemon without its launcher says how to get one", async () => {
  for (const method of ["releases.apply", "releases.undo", "releases.restart"])
    expect(CONNECTION_ONLY).toContain(method);
  let k: KernelContext | undefined;
  const test = await testDaemon({
    features: [
      {
        install: (kernel) => {
          k = kernel;
        },
      },
    ],
  });
  running.push(test);
  const asked = k?.methods.call("releases.list", {}, WINDOW);
  await expect(asked).rejects.toBeInstanceOf(RpcFailure);
  await expect(asked).rejects.toMatchObject({ code: "unsupported" });
});
