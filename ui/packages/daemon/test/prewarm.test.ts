/** Verifies the worker standby by recording module loads separately from one-shot thread bindings. */

import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HostStandby } from "../src/host-standby.ts";
import { Host } from "../src/supervisor.ts";
import { within } from "./kernel/support.ts";
import { cleanup, client, started } from "./threads/support.ts";

const entry = new URL("./fixtures/prewarm-host.ts", import.meta.url);
const hosts: Host[] = [];
const deadlineMs = 3_000;
let standby: HostStandby;
let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "omfp-prewarm-"));
  process.env.OMFP_TEST_PREWARM_DIR = directory;
  standby = new HostStandby(entry, deadlineMs);
});

afterEach(async () => {
  await standby.setEnabled(false);
  await Promise.all(hosts.splice(0).map((host) => host.stop()));
  await cleanup();
  delete process.env.OMFP_TEST_PREWARM_DIR;
  delete process.env.OMFP_TEST_PREWARM_ENV;
  rmSync(directory, { recursive: true, force: true });
});

const loaded = () =>
  readdirSync(directory)
    .filter((name) => name.startsWith("loaded-"))
    .map((name) => name.slice("loaded-".length));
const bound = () => readdirSync(directory).filter((name) => name.startsWith("bound-"));

function thread(agentDir: string, started?: () => void): Host {
  const host = new Host(
    {
      name: `thread/${agentDir}`,
      entry,
      init: () => ({ agentDir }),
      standby,
      deadlineMs,
      heartbeatMs: 1_000,
      maxRestarts: 2,
      restartWindowMs: 60_000,
    },
    { attach: () => {}, ...(started === undefined ? {} : { started }) },
  );
  hosts.push(host);
  return host;
}

// spec: DMN-1447
test("only the user's init opts the daemon into unbound thread workers, including on reload", async () => {
  const userInit = join(directory, "init.ts");
  writeFileSync(userInit, "export default () => {};");
  const { test: daemon } = await started({ userInit, threadHost: entry, workspaces: [] });
  const user = client(daemon);
  expect((await user.call("settings.get", {})).threads?.prewarm).toBeUndefined();
  expect(loaded()).toEqual([]);

  const warmed = Promise.withResolvers<void>();
  const watcher = watch(directory, () => {
    if (loaded().length > 0) warmed.resolve();
  });
  try {
    writeFileSync(userInit, "export default (ctx) => { ctx.settings({ threads: { prewarm: 1 } }); };");
    await user.call("workspaces.reload_init", {});
    expect((await user.call("settings.get", {})).threads?.prewarm).toBe(1);
    await within("the unbound worker to load", warmed.promise);
    expect(bound()).toEqual([]);

    writeFileSync(userInit, "export default (ctx) => { ctx.settings({ threads: { prewarm: 0 } }); };");
    await user.call("workspaces.reload_init", {});
    expect((await user.call("settings.get", {})).threads?.prewarm).toBe(0);
  } finally {
    watcher.close();
  }
}, 10_000);

// spec: DMN-1447, DMN-1448
test("one ready worker is unbound until claimed, with a different replacement for an idle restart", async () => {
  expect(loaded()).toEqual([]);
  expect(await standby.setEnabled(true)).toBe(true);
  expect(await standby.setEnabled(true)).toBe(true);
  expect(loaded()).toHaveLength(1);
  expect(bound()).toEqual([]);

  const [first] = loaded();
  const host = thread("one");
  await host.start();
  expect(await host.call("identity", null)).toMatchObject({ id: first, agentDir: "one" });
  expect(await standby.setEnabled(true)).toBe(true);
  const replacement = loaded().find((id) => id !== first);
  expect(replacement).toBeDefined();
  expect(loaded()).toHaveLength(2);
  expect(bound()).toHaveLength(1);

  await host.stop();
  await host.start();
  expect(await host.call("identity", null)).toMatchObject({ id: replacement, agentDir: "one" });
  expect(bound()).toHaveLength(2);
});

// spec: DMN-1447, DMN-1448
test("a crash restart binds the ready replacement; disabling does not stop the bound thread", async () => {
  expect(await standby.setEnabled(true)).toBe(true);
  const first = loaded()[0];
  const restarted = Promise.withResolvers<void>();
  let starts = 0;
  const host = thread("crash", () => {
    if (++starts === 2) restarted.resolve();
  });
  await host.start();
  expect(await standby.setEnabled(true)).toBe(true);
  expect(loaded()).toHaveLength(2);
  const replacement = loaded().find((id) => id !== first);
  // This call may be cut short by the failure it triggers.
  void host.call("crash", null).catch(() => {});
  await within("the restarted thread", restarted.promise);
  expect(await standby.setEnabled(false)).toBe(false);
  expect(await host.call("identity", null)).toMatchObject({ id: replacement, agentDir: "crash" });
  await host.stop();
  await host.start();
  expect(await host.call("identity", null)).not.toMatchObject({ id: replacement });
});

// spec: DMN-1274, DMN-1448
test("a stale environment forces a cold start with the correct snapshot", async () => {
  process.env.OMFP_TEST_PREWARM_ENV = "before";
  expect(await standby.setEnabled(true)).toBe(true);
  const [stale] = loaded();
  process.env.OMFP_TEST_PREWARM_ENV = "after";
  const host = thread("one");
  await host.start();
  const identity = await host.call("identity", null);
  expect(identity).toMatchObject({ launchEnv: "after" });
  expect(identity).not.toMatchObject({ id: stale });
  expect(bound()).toHaveLength(1);
});

// spec: DMN-1448
test("an unsuccessful prewarm ends without a retry loop, and disabling cancels a load in flight", async () => {
  delete process.env.OMFP_TEST_PREWARM_DIR;
  expect(await standby.setEnabled(true)).toBe(false);
  expect(loaded()).toEqual([]);

  process.env.OMFP_TEST_PREWARM_DIR = directory;
  const warming = standby.setEnabled(true);
  await standby.setEnabled(false);
  expect(await warming).toBe(false);
  const host = thread("one");
  await host.start();
  expect(await host.call("identity", null)).toMatchObject({ agentDir: "one" });
  expect(bound()).toHaveLength(1);
});
