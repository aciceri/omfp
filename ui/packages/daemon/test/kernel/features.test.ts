// The kernel's extension points against a real daemon (fake hosts, port 0, a temporary directory): a feature's
// methods reached by windows, agents (a thread host's `kernel.call`) and workspaces (a workspace host's `kernel.call`)
// with the caller's principal; a feature's topic with snapshot, events and transient frames; window requests and their
// answers; per-feature migrations; and the workspaces root.

import { afterEach, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { PROTOCOL_VERSION, threadTopic } from "@omfp/protocol";
import type { Client } from "../../../client/src/index.ts";
import type { DaemonOptions, Feature, KernelContext } from "../../src/index.ts";
import { Params } from "../../src/kernel/errors.ts";
import { RpcFailure } from "../../src/rpc.ts";
import {
  RawSocket,
  removeDir,
  resultOf,
  snapshotPosition,
  type TestDaemon,
  testDaemon,
  until,
  client as wsClient,
} from "./support.ts";

const running: TestDaemon[] = [];
const clients: Client[] = [];

afterEach(async () => {
  for (const client of clients.splice(0)) client.close();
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

function client(test: TestDaemon, name = "features-test"): Client {
  const created = wsClient(test.daemon, { name });
  clients.push(created);
  return created;
}

/** Calls a method outside the protocol's table, which the typed client does not take. */
function callRaw(client: Client, method: string, params: unknown): Promise<unknown> {
  return (client.call as (method: string, params: unknown) => Promise<unknown>)(method, params);
}

/** A feature with a method answering who called it, a counter topic, and window requests. */
const probe: Feature = {
  install(k: KernelContext) {
    k.methods.define("test.whoami", (_params, call) => call);
    const counters = new Map<string, ReturnType<typeof counterLog>>();
    const counterLog = (id: string) => k.topics.log(`counter/${id}`, 0, (total: number, n: number) => total + n);
    const counter = (id: string) => {
      const known = counters.get(id) ?? counterLog(id);
      counters.set(id, known);
      return known;
    };
    k.topics.define("counter", (id) => {
      if (id === undefined) throw new RpcFailure("bad_request", "a counter needs an id");
      return counter(id);
    });
    k.methods.define("test.count", (raw) => {
      const params = new Params("test.count", raw);
      counter(params.string("id")).push(Number(params.raw("n")));
      return {};
    });
    k.methods.define("test.flash", (raw) => {
      k.topics.transient(`counter/${new Params("test.flash", raw).string("id")}`, { kind: "flash" });
      return {};
    });
    k.methods.define("test.ask", (raw, call) => {
      const params = new Params("test.ask", raw);
      const target = params.raw("connection") ?? call.connection;
      if (typeof target !== "number") throw params.invalid("no window to ask");
      return k.windows.request(target, { kind: "run_command", command: params.string("command"), args: [] });
    });
    k.methods.define("test.windows", () => k.windows.connections());
  },
};

test("a feature's method answers windows with their principal; a second definition is refused", async () => {
  const test = await started({ features: [probe] });
  const window = client(test, "the-window");
  await until(window, "hello", (model) => model.connection.kind === "connected");
  const status = window.model.connection;
  const connection = status.kind === "connected" ? status.hello.connection : -1;
  expect(await callRaw(window, "test.whoami", {})).toEqual({
    client: "the-window",
    connection,
    principal: { kind: "window", connection },
  });
  const duplicate: Feature = { install: (k) => k.methods.define("threads.create", () => null) };
  // A data directory of its own: this one belongs to the daemon still running (DMN-936).
  await expect(testDaemon({ features: [duplicate], dataDir: join(test.dir, "other-data") }, test)).rejects.toThrow(
    "already defined",
  );
});

test("a thread's agent and a workspace's code call methods through kernel.call as themselves", async () => {
  const test = await started({ features: [probe] });
  const user = client(test);
  const [workspace] = (await user.call("workspaces.list", {})).workspaces;
  const workspaceId = workspace?.id ?? "";
  const thread = await user.call("threads.create", { workspace: { id: workspaceId } });
  user.subscribe(threadTopic(thread.id));
  await user.call("thread.prompt", { threadId: thread.id, text: "call test.whoami {}" });
  await until(user, "the agent's call", (model) => model.thread(thread.id)?.state.transcript.length === 2);
  const said = user.model.thread(thread.id)?.state.transcript[1]?.message;
  const content = said !== undefined && "content" in said && Array.isArray(said.content) ? said.content : [];
  const text: unknown = content[0] !== undefined && "text" in content[0] ? content[0].text : undefined;
  expect(JSON.parse(String(text))).toEqual({
    client: `thread/${thread.id}`,
    connection: null,
    principal: { kind: "agent", threadId: thread.id },
  });

  const raw = await RawSocket.ready(test.daemon);
  const fromWorkspace = await raw.request("workspace.call", {
    workspaceId,
    method: "kernel",
    params: { method: "test.whoami", params: {} },
  });
  expect(resultOf(fromWorkspace)).toEqual({
    client: `workspace/${workspaceId}`,
    connection: null,
    principal: { kind: "workspace", workspaceId },
  });
  const unknown = await raw.request("workspace.call", {
    workspaceId,
    method: "kernel",
    params: { method: "no.such", params: {} },
  });
  expect(unknown).toMatchObject({ ok: false, error: { code: "bad_request", message: "unknown method `no.such`" } });
  raw.close();
});

// spec: DMN-1777
test("only the adapter supplies a principal and a thread cannot ask for a workspace activation", async () => {
  let effects = 0;
  const test = await started({ features: [{ install: (k) => k.methods.define("test.write", () => ++effects) }] });
  const user = client(test);
  const [workspace] = (await user.call("workspaces.list", {})).workspaces;
  const workspaceId = workspace?.id ?? "";
  const thread = await user.call("threads.create", { workspace: { id: workspaceId } });
  user.subscribe(threadTopic(thread.id));
  const raw = await RawSocket.ready(test.daemon);
  const forged = { method: "test.write", params: {}, principal: { kind: "user" } };
  const invalid = await raw.request("workspace.call", { workspaceId, method: "kernel", params: forged });
  raw.close();
  expect(invalid).toMatchObject({ ok: false, error: { code: "bad_request" } });
  for (const [i, text] of [
    `raw kernel.call ${JSON.stringify(forged)}`,
    'raw kernel.call {"method":42}',
    'raw kernel.workspace_eval {"code":"return 1","activation":"old"}',
    'raw kernel.workspace_eval {"code":42}',
    'raw kernel.call {"method":"test.write"}',
  ].entries()) {
    await user.call("thread.prompt", { threadId: thread.id, text });
    const length = (i + 1) * 2;
    await until(user, "the reply", (model) => model.thread(thread.id)?.state.transcript.length === length);
    const answer = user.model.thread(thread.id)?.state.transcript.at(-1)?.message;
    expect(JSON.stringify(answer)).toContain(i === 4 ? '"text":"1"' : "error bad_request");
  }
  expect(effects).toBe(1);
});

test("a feature's topic gives snapshots, numbered events and transient frames to its followers", async () => {
  const test = await started({ features: [probe] });
  const follower = await RawSocket.ready(test.daemon);
  const other = await RawSocket.ready(test.daemon);
  const position = snapshotPosition(resultOf(await follower.request("subscribe", { topic: "counter/a" })));
  expect(position.seq).toBe(0);
  resultOf(await other.request("test.count", { id: "a", n: 2 }));
  resultOf(await other.request("test.count", { id: "a", n: 3 }));
  resultOf(await other.request("test.flash", { id: "a" }));
  // A feature's transient event is its own JSON, outside the protocol's `TransientEvent`.
  const flash: unknown = await follower.next("the transient frame", (frame) => frame.type === "transient");
  expect(flash).toEqual({ type: "transient", topic: "counter/a", event: { kind: "flash" } });
  const events = follower.frames.filter((frame) => frame.type === "event");
  expect(events.map((frame) => frame.type === "event" && [frame.seq, frame.event])).toEqual([
    [1, 2],
    [2, 3],
  ]);
  expect(other.frames.filter((frame) => frame.type === "transient")).toEqual([]);
  const later = await RawSocket.ready(test.daemon);
  expect(resultOf(await later.request("subscribe", { topic: "counter/a" }))).toMatchObject({ state: 5, seq: 2 });
  expect(await later.request("subscribe", { topic: "counter" })).toMatchObject({
    ok: false,
    error: { code: "bad_request", message: "a counter needs an id" },
  });
  for (const socket of [follower, other, later]) socket.close();
});

test("a window request reaches its window, which alone answers it; a window that goes fails it", async () => {
  const test = await started({ features: [probe] });
  const window = client(test, "answering");
  window.onWindowRequest((frame) => {
    const command = frame.request.kind === "run_command" ? frame.request.command : "";
    void window.call("windows.answer", { requestId: frame.id, answer: { kind: "ran", command } });
  });
  // Only a connection that reported its state counts as a window (DMN-1360).
  await callRaw(window, "widgets.report", { widgets: [] });
  expect(await callRaw(window, "test.ask", { command: "theme.toggle" })).toEqual({
    kind: "ran",
    command: "theme.toggle",
  });
  const windows = (await callRaw(window, "test.windows", {})) as { client: string }[];
  expect(windows.map(({ client }) => client)).toEqual(["answering"]);

  // A window that never answers, asked by another one; a third window cannot answer for it.
  const silent = await RawSocket.open(test.daemon.url);
  const hello = await silent.request("system.hello", {
    token: test.daemon.token,
    protocol: PROTOCOL_VERSION,
    client: "s",
  });
  const helloResult = resultOf(hello);
  const silentConnection =
    typeof helloResult === "object" && helloResult !== null && "connection" in helloResult
      ? Number(helloResult.connection)
      : -1;
  const asker = await RawSocket.ready(test.daemon);
  const asked = asker.request("test.ask", { command: "never", connection: silentConnection });
  const request = await silent.next("the request", (frame) => frame.type === "window_request");
  const requestId = request.type === "window_request" ? request.id : "";
  expect(request).toMatchObject({ request: { kind: "run_command", command: "never", args: [] } });
  expect(
    await asker.request("windows.answer", { requestId, answer: { kind: "ran", command: "forged" } }),
  ).toMatchObject({ ok: false, error: { code: "not_found" } });
  silent.close();
  expect(await asked).toMatchObject({ ok: false, error: { code: "not_found" } });
  asker.close();
});

test("a feature's migrations run once each, appended statements later", async () => {
  const rows: number[] = [];
  const v1: Feature = {
    install: (k) => {
      k.store.migrate("probe", ["CREATE TABLE probe (n INTEGER)", "INSERT INTO probe VALUES (1)"]);
      k.store.migrate("probe", ["CREATE TABLE probe (n INTEGER)", "INSERT INTO probe VALUES (1)"]);
    },
  };
  const first = await started({ features: [v1] });
  await first.stop();
  running.splice(running.indexOf(first), 1);
  const v2: Feature = {
    install: (k) => {
      k.store.migrate("probe", [
        "CREATE TABLE probe (n INTEGER)",
        "INSERT INTO probe VALUES (1)",
        "INSERT INTO probe VALUES (2)",
      ]);
      for (const row of k.store.db.query<{ n: number }, []>("SELECT n FROM probe ORDER BY n").all()) rows.push(row.n);
    },
  };
  running.push(await testDaemon({ features: [v2] }, first));
  expect(rows).toEqual([1, 2]);
});

// spec: DMN-1721
test("a defect thrown in a method is logged once with the method and where it was thrown; a refusal is not", async () => {
  const lines: string[] = [];
  const broken: Feature = {
    install(k) {
      k.methods.define("probe.defect", () => {
        throw new TypeError("no such list");
      });
      k.methods.define("probe.refusal", () => {
        throw new RpcFailure("conflict", "taken");
      });
    },
  };
  const test = await started({ features: [broken], log: (line) => lines.push(line) });
  const socket = await RawSocket.ready(test.daemon);
  expect(await socket.request("probe.refusal", {})).toMatchObject({ ok: false, error: { code: "conflict" } });
  expect(await socket.request("probe.defect", {})).toMatchObject({
    ok: false,
    error: { code: "internal", message: "no such list" },
  });
  socket.close();
  const logged = lines.filter((line) => line.includes("probe."));
  expect(logged.length).toBe(1);
  expect(logged[0]).toStartWith("probe.defect failed on a defect: TypeError: no such list");
  expect(logged[0]).toContain("features.test.ts");
});

// spec: DMN-1720
test("a daemon refuses a store that a newer one wrote, naming the feature and both steps", async () => {
  const migrating = (statements: string[]): Feature => ({ install: (k) => k.store.migrate("probe", statements) });
  const first = await started({
    features: [migrating(["CREATE TABLE probe (n INTEGER)", "INSERT INTO probe VALUES (1)"])],
  });
  await first.stop();
  running.splice(running.indexOf(first), 1);
  // The same data folder, and a daemon that knows one statement of the two that ran.
  const refusal: unknown = await testDaemon({ features: [migrating(["CREATE TABLE probe (n INTEGER)"])] }, first).then(
    (daemon) => running.push(daemon),
    (error: unknown) => error,
  );
  expect(refusal instanceof Error && refusal.message).toBe(
    "this omfp is older than its data: `probe` of the store is at step 2, and this omfp knows 1; start the omfp that " +
      "wrote the data, or give this one another data folder (--data)",
  );
  // The newer daemon still starts on it: the refusal changed nothing.
  running.push(
    await testDaemon(
      { features: [migrating(["CREATE TABLE probe (n INTEGER)", "INSERT INTO probe VALUES (1)"])] },
      first,
    ),
  );
});

// spec: DMN-1271
test("on a first start, the workspaces root's visible directories come first, then the command line's", async () => {
  const probeDaemon = await started();
  await probeDaemon.stop();
  running.splice(running.indexOf(probeDaemon), 1);
  const home = join(probeDaemon.dir, "home");
  for (const name of ["zeta", "eta", ".hidden"]) mkdirSync(join(home, name), { recursive: true });
  // A data directory of its own: no workspace has a stored place yet.
  const test = await testDaemon({ home, dataDir: join(probeDaemon.dir, "fresh-data") }, probeDaemon);
  running.push(test);
  const lister = client(test);
  const listed = await lister.call("workspaces.list", {});
  expect(listed.workspaces.map(({ name, position }) => [name, position])).toEqual([
    ["eta", 0],
    ["zeta", 1],
    ["alpha", 2],
    ["beta", 3],
  ]);
});

test("a follower of one thread hears only that thread's events, until it stops", async () => {
  let kernel: KernelContext | undefined;
  const capture: Feature = {
    install(k) {
      kernel = k;
    },
  };
  const test = await started({ features: [capture] });
  const user = client(test);
  const [workspace] = (await user.call("workspaces.list", {})).workspaces;
  const followed = await user.call("threads.create", { workspace: { id: workspace?.id ?? "" } });
  const other = await user.call("threads.create", { workspace: { id: workspace?.id ?? "" } });
  if (kernel === undefined) throw new Error("the feature was not installed");
  const heard: string[] = [];
  const stop = kernel.threads.onThreadEvent(followed.id, (event, thread) => {
    heard.push(`${thread.id === followed.id ? "followed" : "other"}:${event.kind}`);
  });
  kernel.threads.require(other.id).push({ kind: "command_output", text: "elsewhere" });
  kernel.threads.require(followed.id).push({ kind: "command_output", text: "here" });
  stop();
  kernel.threads.require(followed.id).push({ kind: "command_output", text: "after" });
  expect(heard).toEqual(["followed:command_output"]);
});

// spec: DMN-936
test("a second daemon on a data directory in use fails before its features touch anything", async () => {
  const installs: string[] = [];
  const recorder = (name: string): Feature => ({
    install: (k) => {
      installs.push(name);
      // As a feature recovering state would: a write to the shared store.
      k.store.migrate("probe-recovery", ["CREATE TABLE recovered (owner TEXT)"]);
      k.store.db.query("INSERT INTO recovered VALUES ($owner)").run({ owner: name });
    },
  });
  const first = await started({ features: [recorder("first")] });
  await expect(testDaemon({ features: [recorder("second")] }, first)).rejects.toThrow("in use by another omfp daemon");
  expect(installs).toEqual(["first"]);
  const user = client(first);
  expect((await user.call("workspaces.list", {})).workspaces.length).toBe(2);
  user.close();

  // Once the first daemon stopped, the directory is free again, and it holds only the first daemon's write.
  await first.stop();
  running.splice(running.indexOf(first), 1);
  let owners: string[] = [];
  const reader: Feature = {
    install: (k) => {
      owners = k.store.db
        .query<{ owner: string }, []>("SELECT owner FROM recovered")
        .all()
        .map(({ owner }) => owner);
    },
  };
  running.push(await testDaemon({ features: [reader] }, first));
  expect(owners).toEqual(["first"]);
});

test("an agent's failed call keeps the error's details: a kept thread's id after a refused first prompt", async () => {
  const test = await started();
  const user = client(test);
  const [workspace] = (await user.call("workspaces.list", {})).workspaces;
  const agent = await user.call("threads.create", { workspace: { id: workspace?.id ?? "" } });
  user.subscribe(threadTopic(agent.id));
  const request = JSON.stringify({ workspace: { id: workspace?.id ?? "" }, prompt: "refuse" });
  await user.call("thread.prompt", { threadId: agent.id, text: `call threads.create ${request}` });
  await until(user, "the agent's failed call", (model) => model.thread(agent.id)?.state.transcript.length === 2);
  const said = JSON.stringify(user.model.thread(agent.id)?.state.transcript[1]?.message);
  const kept = /error omp_error: the fake refuses this prompt \{\\"threadId\\":\\"([A-Z0-9]+)\\"\}/.exec(said);
  expect(kept).not.toBeNull();
  const threads = (await user.call("workspaces.list", {})).workspaces[0]?.threadIds ?? [];
  expect(threads).toContain(kept?.[1] ?? "");
});
