// What the core gives plugins in the plugin hosts against the real kernel, user host and workspace hosts (fake thread
// hosts): `user.call` and the caller a method learns, `ctx.call` in the user host, `ctx.auth.token`,
// `ctx.threads.follow` and `ctx.threads.signal`, and the lifecycle events `window/closed`, `thread/stopped` and
// `daemon/stopping`.

import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ServerFrame } from "@omfp/protocol";
import { authFile } from "../../src/pi/models.ts";
import { RawSocket, removeDir, resultOf, type TestDaemon, testDaemon, within } from "./support.ts";

const WORKSPACE_HOST = new URL("../../src/hosts/workspace.ts", import.meta.url);

/** What a host's plugin wrote to the log. */
interface Logged {
  host: string;
  event: string;
  value?: unknown;
}

/**
 * The user's init file: `user-side` (user host only, `inject: ["auth"]`) and `workspace-side` (workspace hosts only)
 * log each lifecycle event and the events of the threads they follow to `log` as `{ host, event, value }` lines (`host`
 * `user` or the workspace's id), and define the `probe.*` methods the tests call.
 */
const userInit = (log: string) => `
import { appendFileSync } from "node:fs";

const log = (host, event, value) => appendFileSync(${JSON.stringify(log)}, JSON.stringify({ host, event, value }) + "\\n");

function common(ctx, host) {
  ctx.methods.define("probe.caller", (_params, caller) => caller);
  ctx.methods.define("probe.follow", async ({ threadId }) => {
    const followed = await ctx.threads.follow(threadId, (event) => log(host, "followed", event.kind));
    return { title: followed.summary.title, workspaceId: followed.summary.workspaceId };
  });
  ctx.methods.define("probe.signal", async ({ threadId, data }) => {
    await ctx.threads.signal(threadId, "probe", data);
    return {};
  });
  ctx.on("window/closed", (windowId) => log(host, "window/closed", windowId));
  ctx.on("thread/stopped", (threadId) => log(host, "thread/stopped", threadId));
  ctx.on("daemon/stopping", async () => {
    // A listener that awaits a timer: the daemon waits for it before it terminates the host.
    const { promise, resolve } = Promise.withResolvers();
    setTimeout(resolve, 20);
    await promise;
    log(host, "daemon/stopping");
  });
}

const userSide = {
  name: "user-side",
  inject: ["auth"],
  apply(ctx) {
    common(ctx, "user");
    ctx.methods.define("probe.token", async ({ providerId }) => (await ctx.auth.token(providerId)) ?? null);
    ctx.methods.define("probe.workspaces", async () => (await ctx.call("workspaces.list", {})).workspaces.length);
  },
};

const workspaceSide = {
  name: "workspace-side",
  inject: ["omfp"],
  apply(ctx) {
    common(ctx, ctx.omfp.workspaceId);
    ctx.methods.define("probe.user_call", () => ctx.call("user.call", { method: "probe.workspaces", params: {} }));
  },
};

export default (ctx) => {
  ctx.plugin(userSide);
  ctx.plugin(workspaceSide);
};
`;

let daemon: TestDaemon;
let socket: RawSocket;
let configDir: string;
let log: string;
let alpha: string;
let beta: string;

beforeEach(async () => {
  configDir = realpathSync(mkdtempSync(join(tmpdir(), "omfp-plugin-hosts-")));
  log = join(configDir, "events.jsonl");
  const init = join(configDir, "init.ts");
  writeFileSync(init, userInit(log));
  daemon = await testDaemon({ workspaceHost: WORKSPACE_HOST, configDir, userInit: init });
  socket = await RawSocket.ready(daemon.daemon);
  const { workspaces } = resultOf(await socket.request("workspaces.list", {})) as {
    workspaces: { id: string; name: string }[];
  };
  alpha = workspaces.find((workspace) => workspace.name === "alpha")?.id ?? "";
  beta = workspaces.find((workspace) => workspace.name === "beta")?.id ?? "";
});

afterEach(async () => {
  socket.close();
  await daemon.stop();
  removeDir(daemon);
  rmSync(configDir, { recursive: true, force: true });
});

const userCall = (method: string, params: unknown, on = socket) => on.request("user.call", { method, params });
const workspaceCall = (workspaceId: string, method: string, params: unknown) =>
  socket.request("workspace.call", { workspaceId, method, params });

async function createThread(workspaceId: string): Promise<string> {
  const { id } = resultOf(await socket.request("threads.create", { workspace: { id: workspaceId } })) as { id: string };
  return id;
}

function logged(): Logged[] {
  if (!existsSync(log)) return [];
  return readFileSync(log, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Logged);
}

/** The log once `check` holds for it: read again at each change of its folder. */
async function loggedOnce(check: (entries: Logged[]) => boolean): Promise<Logged[]> {
  const { promise, resolve } = Promise.withResolvers<Logged[]>();
  const watcher = watch(dirname(log), () => {
    const entries = logged();
    if (check(entries)) resolve(entries);
  });
  try {
    const entries = logged();
    if (check(entries)) return entries;
    return await within(log, promise, () => JSON.stringify(logged()));
  } finally {
    watcher.close();
  }
}

const has = (host: string, event: string, value?: unknown) => (entries: Logged[]) =>
  entries.some(
    (entry) => entry.host === host && entry.event === event && (value === undefined || entry.value === value),
  );

// spec: PRT-456
test("a window reaches the user host's methods with user.call, which learn the calling window", async () => {
  const caller = resultOf(await userCall("probe.caller", {})) as { client: string; window: number };
  expect(caller.client).toBe("raw");
  expect(typeof caller.window).toBe("number");
  const other = await RawSocket.ready(daemon.daemon);
  const otherCaller = resultOf(await userCall("probe.caller", {}, other)) as { window: number };
  expect(otherCaller.window).not.toBe(caller.window);
  other.close();
  // The workspace host's methods learn their window the same way.
  expect(resultOf(await workspaceCall(alpha, "probe.caller", {}))).toEqual(caller);
  expect(await userCall("probe.missing", {})).toMatchObject({ ok: false, error: { code: "not_found" } });
  // Workspace code cannot call it: it is a window's.
  expect(await workspaceCall(alpha, "probe.user_call", {})).toMatchObject({
    ok: false,
    error: { code: "unauthorized" },
  });
  // The user host's own `ctx.call` runs as the user.
  expect(resultOf(await userCall("probe.workspaces", {}))).toBe(2);
});

// spec: DMN-1225
test("ctx.auth.token reads omfp's pi auth store in the user host", async () => {
  expect(resultOf(await userCall("probe.token", { providerId: "anthropic" }))).toBeNull();
  writeFileSync(
    authFile(join(daemon.dataDir, "pi-agent")),
    JSON.stringify({ anthropic: { type: "api_key", key: "sk-test" } }),
  );
  expect(resultOf(await userCall("probe.token", { providerId: "anthropic" }))).toBe("sk-test");
  expect(resultOf(await userCall("probe.token", { providerId: "openai-codex" }))).toBeNull();
  // A workspace host loads no plugin injecting `auth`.
  expect(await workspaceCall(alpha, "probe.token", { providerId: "anthropic" })).toMatchObject({
    ok: false,
    error: { code: "not_found" },
  });
});

// spec: DMN-1226
test("a plugin follows a thread's events and signals the windows following it", async () => {
  const thread = await createThread(alpha);
  resultOf(await socket.request("subscribe", { topic: `thread/${thread}` }));
  expect(resultOf(await userCall("probe.follow", { threadId: thread }))).toEqual({ title: "", workspaceId: alpha });
  expect(resultOf(await workspaceCall(alpha, "probe.follow", { threadId: thread }))).toMatchObject({
    workspaceId: alpha,
  });
  resultOf(await socket.request("thread.prompt", { threadId: thread, text: "hello" }));
  await loggedOnce((entries) => has("user", "followed", "pi")(entries) && has(alpha, "followed", "pi")(entries));
  // A workspace host follows its own workspace's threads only.
  const elsewhere = await createThread(beta);
  expect(await workspaceCall(alpha, "probe.follow", { threadId: elsewhere })).toMatchObject({
    ok: false,
    error: { code: "unauthorized" },
  });

  resultOf(await userCall("probe.signal", { threadId: thread, data: { level: 3 } }));
  const signal = await socket.next(
    "the signal",
    (frame: ServerFrame) => frame.type === "transient" && frame.topic === `thread/${thread}`,
  );
  expect(signal).toEqual({
    type: "transient",
    topic: `thread/${thread}`,
    event: { kind: "signal", name: "probe", data: { level: 3 } },
  });
  expect(await workspaceCall(alpha, "probe.signal", { threadId: elsewhere, data: null })).toMatchObject({
    ok: false,
    error: { code: "unauthorized" },
  });
});

// spec: DMN-1227
test("a closed window, a stopped, archived or deleted thread and the daemon stopping reach the plugins", async () => {
  const caller = resultOf(await userCall("probe.caller", {}, socket)) as { window: number };
  const other = await RawSocket.ready(daemon.daemon);
  const otherCaller = resultOf(await userCall("probe.caller", {}, other)) as { window: number };
  // The workspace hosts that run hear it too.
  resultOf(await workspaceCall(alpha, "probe.caller", {}));
  other.close();
  await loggedOnce(
    (entries) =>
      has("user", "window/closed", otherCaller.window)(entries) &&
      has(alpha, "window/closed", otherCaller.window)(entries),
  );
  expect(has("user", "window/closed", caller.window)(logged())).toBe(false);

  const stopped = await createThread(alpha);
  const archived = await createThread(alpha);
  const deleted = await createThread(alpha);
  const ofBeta = await createThread(beta);
  resultOf(await socket.request("thread.stop", { threadId: stopped }));
  resultOf(await socket.request("threads.archive", { threadId: archived }));
  resultOf(await socket.request("threads.delete", { threadId: deleted }));
  resultOf(await socket.request("thread.stop", { threadId: ofBeta }));
  const entries = await loggedOnce((all) =>
    [stopped, archived, deleted, ofBeta].every((threadId) => has("user", "thread/stopped", threadId)(all)),
  );
  for (const threadId of [stopped, archived, deleted])
    expect(has(alpha, "thread/stopped", threadId)(entries)).toBe(true);
  // A workspace host hears of its own threads only.
  expect(has(alpha, "thread/stopped", ofBeta)(entries)).toBe(false);

  socket.close();
  await daemon.stop();
  expect(has("user", "daemon/stopping")(logged())).toBe(true);
  expect(has(alpha, "daemon/stopping")(logged())).toBe(true);
});
