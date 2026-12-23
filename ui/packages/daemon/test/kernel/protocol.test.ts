// The kernel's WebSocket protocol against a real daemon (fake hosts, port 0, a temporary directory): `system.hello`,
// the `index` topic's snapshot and replay, the answers to methods the daemon does not have, the cap of connections
// waiting for their hello, and the outbound limit.

import { afterEach, expect, test } from "bun:test";
import { basename } from "node:path";
import { INDEX_TOPIC, METHODS, PROTOCOL_VERSION, type ServerFrame } from "@omfp/protocol";
import type { DaemonOptions } from "../../src/index.ts";
import {
  RawSocket,
  removeDir,
  resultOf,
  snapshotPosition,
  type TestDaemon,
  testDaemon,
  until,
  within,
  client as wsClient,
} from "./support.ts";

const running: TestDaemon[] = [];

afterEach(async () => {
  for (const test of running.splice(0)) {
    await test.stop();
    removeDir(test);
  }
});

async function started(overrides: Partial<DaemonOptions> = {}): Promise<TestDaemon> {
  const test = await testDaemon(overrides);
  running.push(test);
  return test;
}

/** The `version` of a `package.json`. */
async function version(file: URL): Promise<string> {
  const manifest: unknown = await Bun.file(file).json();
  if (typeof manifest === "object" && manifest !== null && "version" in manifest) return String(manifest.version);
  throw new Error(`${file} has no version`);
}

test("hello answers the versions, the secret bases and a connection number", async () => {
  const { daemon } = await started();
  const first = wsClient(daemon);
  const second = wsClient(daemon);
  try {
    await until(first, "hello", (model) => model.connection.kind === "connected");
    await until(second, "hello", (model) => model.connection.kind === "connected");
    const one = first.model.connection;
    const two = second.model.connection;
    if (one.kind !== "connected" || two.kind !== "connected") throw new Error("not connected");
    expect(one.hello.protocol).toBe(PROTOCOL_VERSION);
    // The workspace version (ui/package.json), not the daemon package's own.
    expect(one.hello.daemon).toBe(await version(new URL("../../../../package.json", import.meta.url)));
    expect(one.hello.omp).toBe(
      `pi ${await version(new URL("../../node_modules/@earendil-works/pi-coding-agent/package.json", import.meta.url))}`,
    );
    expect(one.hello.widgetBase).toMatch(/^\/widgets\/[A-Za-z0-9_-]{16,}$/);
    expect(one.hello.fileBase).toMatch(/^\/files\/[A-Za-z0-9_-]{16,}$/);
    expect(one.hello.widgetBase.slice("/widgets/".length)).not.toBe(one.hello.fileBase.slice("/files/".length));
    expect(new Set([one.hello.connection, two.hello.connection]).size).toBe(2);
    expect((await fetch(`http://127.0.0.1:${daemon.port}${one.hello.widgetBase}/x.js`)).status).toBe(404);
  } finally {
    first.close();
    second.close();
  }
});

test("hello lists the methods the registry defines; the client never sends one missing there", async () => {
  const called: string[] = [];
  const { daemon } = await started({
    features: [
      {
        install(k) {
          k.methods.define("test.echo", async (params) => params);
          k.methods.onCalled((name) => called.push(name));
        },
      },
    ],
  });
  const client = wsClient(daemon);
  try {
    await until(client, "hello", (model) => model.connection.kind === "connected");
    const connection = client.model.connection;
    if (connection.kind !== "connected") throw new Error("not connected");
    expect(connection.hello.methods).toContain("test.echo");
    expect(connection.hello.methods).toContain("threads.create");
    expect(connection.hello.methods).toEqual([...connection.hello.methods].sort());
    expect(client.model.supports("test.echo")).toBe(true);
    expect(client.model.supports("no.such_method")).toBe(false);
    // A method the protocol may name but this daemon lacks: refused by the client, never sent.
    const refused = client.call("no.such_method" as never, {} as never).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(await refused).toMatchObject({ failure: { kind: "unsupported", method: "no.such_method" } });
    expect(called).not.toContain("no.such_method");
  } finally {
    client.close();
  }
});

test("a wrong token is refused and the connection closed with 4401", async () => {
  const { daemon } = await started();
  const refused = wsClient(daemon, { token: "not-the-token" });
  await within("the client to stop", refused.done);
  expect(refused.model.connection).toEqual({ kind: "unauthenticated" });

  const raw = await RawSocket.open(daemon.url);
  const hello = await raw.request("system.hello", { token: "wrong", protocol: PROTOCOL_VERSION, client: "raw" });
  expect(hello).toMatchObject({ ok: false, error: { code: "unauthorized" } });
  expect((await within("the close", raw.closed)).code).toBe(4401);
});

test("a request before system.hello closes the connection with 4401", async () => {
  const { daemon } = await started();
  const raw = await RawSocket.open(daemon.url);
  raw.send({ type: "request", id: "1", method: "workspaces.list", params: {} });
  expect((await within("the close", raw.closed)).code).toBe(4401);
});

test("an unsupported protocol version answers version_mismatch and closes with 4426", async () => {
  const { daemon } = await started();
  const raw = await RawSocket.open(daemon.url);
  const hello = await raw.request("system.hello", { token: daemon.token, protocol: 999, client: "raw" });
  expect(hello).toMatchObject({
    ok: false,
    error: { code: "version_mismatch", details: { supported: [PROTOCOL_VERSION] } },
  });
  expect((await within("the close", raw.closed)).code).toBe(4426);
});

// spec: DMN-022
test("the index snapshot lists the command line's workspaces", async () => {
  const test = await started();
  const follower = wsClient(test.daemon);
  try {
    follower.subscribe(INDEX_TOPIC);
    await until(follower, "the index", (model) => model.topic(INDEX_TOPIC)?.sync.kind === "live");
    // The model keys workspaces by id; the column's order is their `position`.
    const workspaces = [...follower.model.index.workspaces.values()].sort((a, b) => a.position - b.position);
    expect(workspaces.map(({ name, path, position }) => ({ name, path, position }))).toEqual(
      test.workspaces.map((path, position) => ({ name: basename(path), path, position })),
    );
    expect(workspaces.map(({ name }) => name)).toEqual(["alpha", "beta"]);
    expect(workspaces[0]?.folders.map(({ name }) => name)).toEqual(["linked", "src"]);
    expect(follower.model.index.settings).toEqual({ ui: {}, keymap: [], error: null });
    expect(follower.model.index.theme).toEqual({ css: null });
    const listed = await follower.call("workspaces.list", {});
    expect(listed.workspaces).toEqual(workspaces);
  } finally {
    follower.close();
  }
});

// spec: PRT-638, DMN-1726
test("the thread offers what its host installed and rejects absent operations for new and old windows", async () => {
  const { daemon } = await started();
  const client = wsClient(daemon);
  const old = await RawSocket.ready(daemon);
  const fresh = await RawSocket.open(daemon.url);
  try {
    resultOf(
      await fresh.request("system.hello", {
        token: daemon.token,
        protocol: PROTOCOL_VERSION,
        client: "fresh",
        agentVersion: 1,
      }),
    );
    const [workspace] = (await client.call("workspaces.list", {})).workspaces;
    const thread = await client.call("threads.create", { workspace: { id: workspace?.id ?? "" } });
    const params = { threadId: thread.id };
    client.subscribe(INDEX_TOPIC);
    await client.call("thread.state", params);
    await until(client, "running thread", (model) => model.index.threads.get(thread.id)?.process.state === "running");
    // This worker offers only the conversation and voice logging. A caller cannot add an operation to it.
    expect(client.model.index.threads.get(thread.id)?.agentMethods).toEqual([]);
    const request = { ...params, agentMethods: ["thread.compact"] };
    expect(await fresh.request("thread.compact", request)).toMatchObject({
      ok: false,
      error: { code: "unsupported", message: expect.stringContaining("Nothing changed") },
    });
    expect(await old.request("thread.compact", request)).toMatchObject({ ok: false, error: { code: "omp_error" } });
    expect(await old.request("thread.session", params)).toMatchObject({ ok: true });
    expect(await fresh.request("thread.prompt", { ...params, text: "still here" })).toMatchObject({ ok: true });
  } finally {
    old.close();
    fresh.close();
    client.close();
  }
});

test("a resubscription from a kept position replays the missed events, an unknown one gets a snapshot", async () => {
  const { daemon } = await started();
  const first = await RawSocket.ready(daemon);
  const since = snapshotPosition(resultOf(await first.request("subscribe", { topic: INDEX_TOPIC })));
  first.close();

  const other = wsClient(daemon);
  const [workspace] = (await other.call("workspaces.list", {})).workspaces;
  const created = await other.call("threads.create", { workspace: { id: workspace?.id ?? "" }, title: "missed" });
  other.close();

  const again = await RawSocket.ready(daemon);
  const replay = await again.request("subscribe", { topic: INDEX_TOPIC, since });
  expect(resultOf(replay)).toEqual({ mode: "replay", epoch: since.epoch, fromSeq: since.seq + 1 });
  const isEvent = (frame: ServerFrame) => frame.type === "event" && frame.topic === INDEX_TOPIC;
  await again.next("the missed thread", (frame) => isEvent(frame) && JSON.stringify(frame).includes(created.id));
  const events = again.frames.filter(isEvent);
  expect(events.map((frame) => frame.type === "event" && frame.seq)).toEqual(
    events.map((_, index) => since.seq + 1 + index),
  );
  expect(events[0]).toMatchObject({ event: { kind: "thread_upserted", thread: { id: created.id, title: "missed" } } });

  const stale = await again.request("subscribe", { topic: INDEX_TOPIC, since: { epoch: "gone", seq: 1 } });
  expect(resultOf(stale)).toMatchObject({ mode: "snapshot" });
  again.close();
});

// spec: PRT-621
test("retired thread and job methods are unknown, not advertised or in the protocol table", async () => {
  const { daemon } = await started();
  const raw = await RawSocket.ready(daemon);
  const c = wsClient(daemon);
  try {
    await until(c, "hello", (model) => model.connection.kind === "connected");
    const connection = c.model.connection;
    if (connection.kind !== "connected") throw new Error("not connected");
    expect(connection.hello.methods).toContain("threads.fork");
    expect(connection.hello.methods).toContain("jobs.enable");
    for (const method of ["thread.btw", "thread.goal", "thread.fork", "jobs.define", "jobs.remove"]) {
      expect(METHODS.some((known) => known === method)).toBe(false);
      expect(connection.hello.methods).not.toContain(method);
      expect(await raw.request(method, {})).toMatchObject({
        ok: false,
        error: { code: "bad_request", message: `unknown method \`${method}\`` },
      });
    }
  } finally {
    c.close();
    raw.close();
  }
});

test("methods this daemon has not answer bad_request, unknown topics and threads fail", async () => {
  const { daemon } = await started();
  const raw = await RawSocket.ready(daemon);
  expect(await raw.request("no.such_method", {})).toMatchObject({
    ok: false,
    error: { code: "bad_request", message: "unknown method `no.such_method`" },
  });
  expect(await raw.request("system.hello", {})).toMatchObject({ ok: false, error: { code: "bad_request" } });
  expect(await raw.request("subscribe", { topic: "nonsense" })).toMatchObject({
    ok: false,
    error: { code: "bad_request" },
  });
  expect(await raw.request("subscribe", { topic: "thread/unknown" })).toMatchObject({
    ok: false,
    error: { code: "not_found" },
  });
  expect(await raw.request("thread.prompt", { threadId: "unknown", text: "hi" })).toMatchObject({
    ok: false,
    error: { code: "not_found" },
  });
  expect(await raw.request("threads.create", { title: "no workspace" })).toMatchObject({
    ok: false,
    error: { code: "bad_request" },
  });
  raw.close();
});

test("hello and since positions take numbers, not their strings or booleans", async () => {
  const { daemon } = await started();
  for (const protocol of [String(PROTOCOL_VERSION), true]) {
    const raw = await RawSocket.open(daemon.url);
    raw.send({
      type: "request",
      id: "h",
      method: "system.hello",
      params: { token: daemon.token, protocol, client: "x" },
    });
    expect((await within("the close", raw.closed)).code).toBe(4401);
  }
  const raw = await RawSocket.ready(daemon);
  const since = { epoch: "e", seq: "1" };
  expect(await raw.request("subscribe", { topic: INDEX_TOPIC, since })).toMatchObject({
    ok: false,
    error: { code: "bad_request" },
  });
  raw.close();
});

test("upgrades beyond the connections waiting for their hello are refused with 503", async () => {
  const { daemon } = await started({ unauthenticatedConnections: 1 });
  const upgrade = () =>
    fetch(daemon.url.replace("ws://", "http://"), {
      headers: {
        connection: "Upgrade",
        upgrade: "websocket",
        "sec-websocket-version": "13",
        "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
      },
    });
  const waiting = await RawSocket.open(daemon.url);
  expect((await upgrade()).status).toBe(503);
  await expect(RawSocket.open(daemon.url)).rejects.toThrow("closed before opening");

  // A refused token gives the permit back before the socket closes.
  waiting.send({ type: "request", id: "h", method: "system.hello", params: { token: "no", protocol: 1, client: "x" } });
  await within("the refusal", waiting.closed);
  const next = await RawSocket.open(daemon.url);
  // So does a hello that checked out.
  resultOf(await next.request("system.hello", { token: daemon.token, protocol: PROTOCOL_VERSION, client: "x" }));
  const third = await RawSocket.ready(daemon);
  next.close();
  third.close();
});

// spec: DMN-1236
test("a desktop shell on the DevTools relay holds a permit until its token checked out", async () => {
  const { daemon } = await started({ unauthenticatedConnections: 1 });
  const shellUrl = daemon.url.replace(/\/api\/ws$/, "/api/cdp?role=shell");
  const shell = await RawSocket.open(shellUrl);
  await expect(RawSocket.open(daemon.url)).rejects.toThrow("closed before opening");
  await expect(RawSocket.open(shellUrl)).rejects.toThrow("closed before opening");
  shell.send({ token: daemon.token });
  // Its token checked out on its own socket: the permit comes back as soon as the daemon read it.
  const next = await within(
    "a connection once the shell's permit is back",
    (async () => {
      for (;;) {
        const opened = await RawSocket.open(daemon.url).catch(() => undefined);
        if (opened !== undefined) return opened;
      }
    })(),
  );
  next.close();
  shell.close();
});

test("an event or a replay that does not fit the outbound limit drops the topic with resync_required", async () => {
  const { daemon } = await started({ outboundLimitBytes: 64 });
  const live = await RawSocket.ready(daemon);
  // A snapshot to a client that buffers nothing is sent whatever its size.
  const since = snapshotPosition(resultOf(await live.request("subscribe", { topic: INDEX_TOPIC })));
  const creator = wsClient(daemon);
  const [workspace] = (await creator.call("workspaces.list", {})).workspaces;
  await creator.call("threads.create", { workspace: { id: workspace?.id ?? "" }, title: "too big" });
  creator.close();
  const isResync = (frame: ServerFrame) => frame.type === "resync_required" && frame.topic === INDEX_TOPIC;
  await live.next("the live resync", isResync);
  expect(live.frames.filter((frame) => frame.type === "event")).toEqual([]);

  const replayed = await RawSocket.ready(daemon);
  const replay = await replayed.request("subscribe", { topic: INDEX_TOPIC, since });
  expect(resultOf(replay)).toMatchObject({ mode: "replay" });
  await replayed.next("the replay's resync", isResync);
  expect(replayed.frames.indexOf(replay)).toBeLessThan(replayed.frames.findIndex(isResync));
  expect(replayed.frames.filter((frame) => frame.type === "event")).toEqual([]);
  live.close();
  replayed.close();
});
