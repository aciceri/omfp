// Threads and workspaces through the kernel with the fake hosts (real workers, port 0, a temporary directory): a
// prompt's events reduce to the transcript, a crashing thread host comes back, threads persist across a restart and
// show their session before their host starts, every host start is a new epoch, `workspace.call` and the thread host's
// evals reach the workspace's host, and init files that failed are logged.

import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { INDEX_TOPIC, type ServerFrame, threadTopic } from "@omfp/protocol";
import { CallError, type Client } from "../../../client/src/index.ts";
import type { DaemonOptions, Feature } from "../../src/index.ts";
import { toErrorBody } from "../../src/kernel/errors.ts";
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

function client(test: TestDaemon): Client {
  const created = wsClient(test.daemon);
  clients.push(created);
  return created;
}

async function firstWorkspace(client: Client): Promise<string> {
  const [workspace] = (await client.call("workspaces.list", {})).workspaces;
  if (workspace === undefined) throw new Error("no workspace");
  return workspace.id;
}

/** The role and text of every transcript message. */
function transcript(client: Client, threadId: string): { role: string; text: string }[] {
  return (client.model.thread(threadId)?.state.transcript ?? []).map(({ message }) => {
    const content = "content" in message ? message.content : undefined;
    const text = Array.isArray(content)
      ? content.map((block) => ("text" in block && typeof block.text === "string" ? block.text : "")).join("")
      : String(content);
    return { role: message.role, text };
  });
}

test("a prompt's events reduce to the transcript, and the index follows the thread", async () => {
  const test = await started();
  const follower = client(test);
  const workspaceId = await firstWorkspace(follower);
  const thread = await follower.call("threads.create", { workspace: { id: workspaceId }, title: "first" });
  expect(thread).toMatchObject({
    title: "first",
    titleSource: "set",
    workspaceId,
    process: { state: "stopped" },
    settled: true,
    needsAttention: false,
    provenance: { createdBy: { kind: "user" }, client: "kernel-test" },
    position: 0,
  });
  const topic = threadTopic(thread.id);
  follower.subscribe(INDEX_TOPIC);
  follower.subscribe(topic);
  await until(follower, "the thread's snapshot", (model) => model.topic(topic)?.sync.kind === "live");

  const prompted = await follower.call("thread.prompt", { threadId: thread.id, text: "hello" });
  expect(prompted.agentInvoked).toBe(true);
  await until(follower, "the reply", (model) => model.thread(thread.id)?.state.transcript.length === 2);
  await until(follower, "a settled thread", (model) => model.thread(thread.id)?.state.settled === true);
  expect(transcript(follower, thread.id)).toEqual([
    { role: "user", text: "hello" },
    { role: "assistant", text: "echo: hello" },
  ]);
  const state = follower.model.thread(thread.id)?.state;
  expect(state?.process).toEqual({ state: "running" });
  expect(state?.session).toMatchObject({ session_id: `fake-${thread.id}`, resumed: false });
  await until(follower, "the summary", (model) => model.index.threads.get(thread.id)?.process.state === "running");
  expect(follower.model.index.workspaces.get(workspaceId)?.threadIds).toEqual([thread.id]);

  expect(await follower.call("thread.stop", { threadId: thread.id })).toEqual({ threadIds: [thread.id] });
  await until(follower, "a stopped thread", (model) => model.thread(thread.id)?.state.process.state === "stopped");
});

// spec: PRT-753, PRT-010, PRT-022
test("only the requesting window learns the provisional ID before the first index publication", async () => {
  const test = await started();
  const workspace = { id: await firstWorkspace(client(test)) };
  const creator = await RawSocket.ready(test.daemon);
  const observer = await RawSocket.ready(test.daemon);
  resultOf(await creator.request("subscribe", { topic: INDEX_TOPIC }));
  resultOf(await observer.request("subscribe", { topic: INDEX_TOPIC }));
  const create = { type: "request", method: "threads.create", params: { workspace, prompt: "hello" } };
  creator.send({ ...create, id: "mine", notifyThreadStart: true });
  const response = await creator.next("creation", (f) => f.type === "response" && f.id === "mine");
  if (response.type !== "response" || !response.ok) throw new Error("The test thread did not start.");
  const first = creator.frames.findIndex((f) => f.type === "thread_starting");
  expect(creator.frames[first]).toEqual({ type: "thread_starting", id: "mine", threadId: expect.any(String) });
  const start = creator.frames[first];
  if (start?.type !== "thread_starting") throw new Error("Missing the private start before indexing.");
  const listed = (f: ServerFrame) =>
    f.type === "event" &&
    f.topic === INDEX_TOPIC &&
    f.event.kind === "thread_upserted" &&
    f.event.thread.id === start.threadId;
  await observer.next("the same thread in the other window", listed);
  expect(response.result).toMatchObject({ id: start.threadId });
  expect(creator.frames.findIndex(listed)).toBeGreaterThan(first);
  expect(creator.frames.filter((f) => f.type === "thread_starting")).toHaveLength(1);
  expect(observer.frames.filter((f) => f.type === "thread_starting")).toHaveLength(0);
  resultOf(await observer.request(create.method, create.params));
  expect(observer.frames.filter((f) => f.type === "thread_starting")).toHaveLength(0);
});

// spec: PRT-753
test("malformed start requests fail before creating a thread", async () => {
  const test = await started();
  const user = client(test);
  const workspace = { id: await firstWorkspace(user) };
  const raw = await RawSocket.ready(test.daemon);
  raw.send({ type: "request", id: "bad", method: "threads.create", params: { workspace }, notifyThreadStart: "yes" });
  expect(await raw.next("rejection", (f) => f.type === "response" && f.id === "bad")).toMatchObject({
    ok: false,
    error: { code: "bad_request" },
  });
  expect((await user.call("threads.list", {})).threads).toEqual([]);
  raw.send({ type: "request", id: "wrong", method: "threads.list", params: {}, notifyThreadStart: true });
  expect(await raw.next("wrong method", (f) => f.type === "response" && f.id === "wrong")).toMatchObject({
    ok: false,
    error: { code: "bad_request" },
  });
  expect(raw.frames.some((f) => f.type === "thread_starting")).toBe(false);
});

test("a first prompt starts the thread, which is titled after it", async () => {
  const test = await started();
  const creator = client(test);
  const workspaceId = await firstWorkspace(creator);
  const thread = await creator.call("threads.create", {
    workspace: { id: workspaceId },
    prompt: "please write a poem about the sea",
  });
  expect(thread).toMatchObject({ title: "please write a poem about the…", titleSource: "placeholder" });
  expect(thread.process).toEqual({ state: "running" });
  const topic = threadTopic(thread.id);
  creator.subscribe(topic);
  await until(creator, "the reply", (model) => model.thread(thread.id)?.state.transcript.length === 2);
});

test("a crashing thread host is reported failed, then runs again", async () => {
  const test = await started();
  const raw = await RawSocket.ready(test.daemon);
  const creator = client(test);
  const thread = await creator.call("threads.create", { workspace: { id: await firstWorkspace(creator) } });
  const topic = threadTopic(thread.id);
  resultOf(await raw.request("subscribe", { topic }));
  const processes = () =>
    raw.frames.flatMap((frame) =>
      frame.type === "event" && frame.topic === topic && "kind" in frame.event && frame.event.kind === "process"
        ? [frame.event.state]
        : [],
    );
  resultOf(await raw.request("thread.prompt", { threadId: thread.id, text: "crash" }));
  const isRunningAfterFailure = (_frame: ServerFrame) => {
    const states = processes().map((process) => process.state);
    return states.lastIndexOf("running") > states.indexOf("failed") && states.includes("failed");
  };
  await raw.next("the restarted host", isRunningAfterFailure);
  expect(processes().map((process) => process.state)).toEqual(["starting", "running", "failed", "starting", "running"]);
  const failed = processes().find((process) => process.state === "failed");
  expect(failed?.state === "failed" && failed.message).toContain("crashed");

  creator.subscribe(topic);
  resultOf(await raw.request("thread.prompt", { threadId: thread.id, text: "again" }));
  await until(creator, "the reply after the restart", (model) =>
    (model.thread(thread.id)?.state.transcript ?? []).some(
      ({ message }) => message.role === "assistant" && JSON.stringify(message).includes("echo: again"),
    ),
  );
  raw.close();
});

test("workspace.call reaches the workspace's host, unknown methods are not_found", async () => {
  const test = await started();
  const raw = await RawSocket.ready(test.daemon);
  const workspaceId = await firstWorkspace(client(test));
  const call = (method: string, params: unknown = { n: 1 }) =>
    raw.request("workspace.call", { workspaceId, method, params });
  expect(resultOf(await call("echo"))).toEqual({ workspaceId, method: "echo", params: { n: 1 } });
  expect(await call("missing")).toMatchObject({ ok: false, error: { code: "not_found" } });
  expect(await call("fail")).toMatchObject({ ok: false, error: { code: "conflict", message: "the fake refuses" } });
  expect(await raw.request("workspace.call", { workspaceId: "nope", method: "echo" })).toMatchObject({
    ok: false,
    error: { code: "not_found" },
  });
  raw.close();
});

test("a thread host's eval runs in its workspace's host", async () => {
  const test = await started();
  const asker = client(test);
  const workspaceId = await firstWorkspace(asker);
  const thread = await asker.call("threads.create", { workspace: { id: workspaceId } });
  asker.subscribe(threadTopic(thread.id));
  await asker.call("thread.prompt", { threadId: thread.id, text: "eval 1 + 1" });
  await until(asker, "the eval's output", (model) => model.thread(thread.id)?.state.transcript.length === 2);
  expect(transcript(asker, thread.id)[1]).toEqual({ role: "assistant", text: `${workspaceId}: 1 + 1` });
});

test("threads persist across a restart of the daemon", async () => {
  const first = await started();
  const creator = client(first);
  const workspaceId = await firstWorkspace(creator);
  const one = await creator.call("threads.create", { workspace: { id: workspaceId }, title: "one" });
  const two = await creator.call("threads.create", { workspace: { id: workspaceId }, title: "two" });
  creator.close();
  await first.stop();
  running.splice(running.indexOf(first), 1);

  const second = await testDaemon({}, first);
  running.push(second);
  const reader = client(second);
  reader.subscribe(INDEX_TOPIC);
  await until(reader, "the index", (model) => model.topic(INDEX_TOPIC)?.sync.kind === "live");
  expect([...reader.model.index.threads.values()].map(({ id, title, position }) => ({ id, title, position }))).toEqual([
    { id: one.id, title: "one", position: 1 },
    { id: two.id, title: "two", position: 0 },
  ]);
  expect(reader.model.index.workspaces.get(workspaceId)?.threadIds).toEqual([two.id, one.id]);
  expect(one.id < two.id).toBe(true);
});

test("after a restart a thread's topic shows its newest session's active branch without starting its host", async () => {
  const first = await started();
  const creator = client(first);
  const thread = await creator.call("threads.create", { workspace: { id: await firstWorkspace(creator) } });
  creator.close();
  await first.stop();
  running.splice(running.indexOf(first), 1);

  const sessions = join(first.dataDir, "threads", thread.id, "sessions");
  mkdirSync(sessions, { recursive: true });
  const header = (id: string) => ({ type: "session", version: 3, id, timestamp: "2026-01-01T00:00:00Z", cwd: "/" });
  const message = (id: string, parentId: string | null, role: string, text: string) => ({
    type: "message",
    id,
    parentId,
    message: role === "system" ? { role, content: text } : { role, content: [{ type: "text", text }], timestamp: 1 },
  });
  const write = (name: string, entries: unknown[], modified: number) => {
    const file = join(sessions, name);
    writeFileSync(file, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
    utimesSync(file, new Date(modified), new Date(modified));
    return file;
  };
  write("2026-01-01_old.jsonl", [header("old"), message("x", null, "user", "stale")], 1_000);
  const newest = write(
    "2026-01-02_new.jsonl",
    [
      header("s-new"),
      message("a", null, "system", "the system prompt"),
      { type: "model_change", id: "b", parentId: "a", provider: "faux", modelId: "faux-1" },
      message("c", "b", "user", "hi"),
      message("d", "c", "assistant", "abandoned branch"),
      message("e", "c", "assistant", "kept"),
    ],
    2_000,
  );

  const second = await testDaemon({}, first);
  running.push(second);
  const reader = client(second);
  reader.subscribe(threadTopic(thread.id));
  await until(reader, "the hydrated thread", (model) => (model.thread(thread.id)?.state.session ?? null) !== null);
  expect(transcript(reader, thread.id)).toEqual([
    { role: "user", text: "hi" },
    { role: "assistant", text: "kept" },
  ]);
  const state = reader.model.thread(thread.id)?.state;
  expect(state?.session).toEqual({ session_id: "s-new", session_file: newest, resumed: true });
  expect(state?.process).toEqual({ state: "stopped" });
});

test("every start of a thread's host begins a new epoch of its topic", async () => {
  const test = await started();
  const creator = client(test);
  const thread = await creator.call("threads.create", { workspace: { id: await firstWorkspace(creator) } });
  const topic = threadTopic(thread.id);
  const raw = await RawSocket.ready(test.daemon);
  const before = snapshotPosition(resultOf(await raw.request("subscribe", { topic })));
  await creator.call("thread.state", { threadId: thread.id });
  const runningFrame = await raw.next(
    "the running process",
    (frame): frame is Extract<ServerFrame, { type: "event" }> =>
      frame.type === "event" &&
      JSON.stringify(frame.event) === JSON.stringify({ kind: "process", state: { state: "running" } }),
  );
  expect(runningFrame.epoch).not.toBe(before.epoch);
  expect(runningFrame.seq).toBe(1);
  const oldEvents = raw.frames.filter((frame) => frame.type === "event" && frame.epoch === before.epoch);
  const resumed = await RawSocket.ready(test.daemon);
  const since = { epoch: before.epoch, seq: oldEvents.length };
  expect(resultOf(await resumed.request("subscribe", { topic, since }))).toMatchObject({
    mode: "snapshot",
    epoch: runningFrame.epoch,
  });
  raw.close();
  resumed.close();
});

test("init files a workspace host could not load are logged, the user's init file reaches every host", async () => {
  const lines: string[] = [];
  const { promise: logged, resolve } = Promise.withResolvers<void>();
  const userInit = "/nowhere/init.ts";
  await started({
    userInit,
    log: (line) => {
      lines.push(line);
      if (lines.filter((entry) => entry.includes(`${userInit} failed to load`)).length === 2) resolve();
    },
  });
  await within("both hosts' errors", logged, () => JSON.stringify(lines));
  expect(lines.toSorted()).toEqual([
    `workspace alpha: ${userInit} failed to load: the fake loads no init files`,
    `workspace beta: ${userInit} failed to load: the fake loads no init files`,
  ]);
});

// spec: DMN-211
test("a first prompt the host refuses keeps the thread and names it in the error", async () => {
  const test = await started();
  const raw = await RawSocket.ready(test.daemon);
  const creator = client(test);
  const workspaceId = await firstWorkspace(creator);
  const refused = await raw.request("threads.create", { workspace: { id: workspaceId }, prompt: "refuse" });
  if (refused.ok) throw new Error("the refused prompt created the thread without an error");
  expect(refused.error).toMatchObject({ code: "omp_error", message: "the fake refuses this prompt" });
  const details = refused.error.details;
  if (typeof details !== "object" || details === null || !("threadId" in details)) {
    throw new Error(`no threadId in ${JSON.stringify(refused.error)}`);
  }
  const id = String(details.threadId);
  const [workspace] = (await creator.call("workspaces.list", {})).workspaces;
  expect(workspace?.threadIds).toEqual([id]);
  // A refused message names nothing; the next one sent again does.
  await creator.call("thread.prompt", { threadId: id, text: "again please" });
  creator.subscribe(INDEX_TOPIC);
  await until(creator, "the named thread", (model) => model.index.threads.get(id)?.title === "again please");
  raw.close();
});

// spec: DMN-211
test("a thread whose host cannot start for its first prompt is not created", async () => {
  const test = await started({ model: { provider: "fake", id: "fail-init" } });
  const creator = client(test);
  const workspaceId = await firstWorkspace(creator);
  const failure = await creator.call("threads.create", { workspace: { id: workspaceId }, prompt: "hello" }).then(
    () => undefined,
    (error: unknown) => (error instanceof CallError ? error.failure : error),
  );
  expect(failure).toMatchObject({ kind: "daemon", error: { code: "thread_failed" } });
  expect((await creator.call("workspaces.list", {})).workspaces[0]?.threadIds).toEqual([]);
  creator.subscribe(INDEX_TOPIC);
  await until(creator, "the index", (model) => model.topic(INDEX_TOPIC)?.sync.kind === "live");
  expect([...creator.model.index.threads.keys()]).toEqual([]);
  // Nor its folder: the sessions folder its start made goes with it.
  const threads = join(test.dataDir, "threads");
  expect(existsSync(threads) ? readdirSync(threads) : []).toEqual([]);
});

test("the first admitted message names an untitled thread, never a titled one, and the name persists", async () => {
  const first = await started();
  const user = client(first);
  const workspaceId = await firstWorkspace(user);
  const untitled = await user.call("threads.create", { workspace: { id: workspaceId } });
  const titled = await user.call("threads.create", { workspace: { id: workspaceId }, title: "named" });
  expect(untitled).toMatchObject({ title: "", titleSource: "placeholder" });
  user.subscribe(INDEX_TOPIC);
  await user.call("thread.prompt", { threadId: untitled.id, text: "one two three four five six seven" });
  await user.call("thread.prompt", { threadId: untitled.id, text: "a later message" });
  await user.call("thread.prompt", { threadId: titled.id, text: "something else entirely" });
  const expected = { [untitled.id]: "one two three four five six…", [titled.id]: "named" };
  const titles = (threads: ReadonlyMap<string, { title: string }>) =>
    Object.fromEntries([untitled.id, titled.id].map((id) => [id, threads.get(id)?.title]));
  await until(user, "the titles", (model) => JSON.stringify(titles(model.index.threads)) === JSON.stringify(expected));
  user.close();
  await first.stop();
  running.splice(running.indexOf(first), 1);

  const second = await testDaemon({}, first);
  running.push(second);
  const reader = client(second);
  reader.subscribe(INDEX_TOPIC);
  await until(reader, "the index", (model) => model.topic(INDEX_TOPIC)?.sync.kind === "live");
  expect(titles(reader.model.index.threads)).toEqual(expected);
});

test("a thread deleted while `thread.state` hydrates it is not started again by that call", async () => {
  // The feature runs both in one turn: `thread.state` waits for its hydration when the thread goes.
  const race: Feature = {
    install: (k) =>
      k.methods.define("test.delete_while_hydrating", async (params, call) => {
        const { threadId } = params as { threadId: string };
        const thread = k.threads.require(threadId);
        const state = k.methods.call("thread.state", { threadId }, call);
        k.threads.remove(threadId);
        const error = await state.then(
          () => null,
          (failure: unknown) => toErrorBody(failure),
        );
        // A host started for it would have made its session directory.
        return { error, sessionDir: existsSync(thread.sessionDir) };
      }),
  };
  const test = await started({ features: [race] });
  const user = client(test);
  const { id } = await user.call("threads.create", { workspace: { id: await firstWorkspace(user) } });
  expect(await callRaw(user, "test.delete_while_hydrating", { threadId: id })).toEqual({
    error: { code: "not_found", message: `thread ${id} was deleted` },
    sessionDir: false,
  });
});

/** Calls a method outside the protocol's table, which the typed client does not take. */
function callRaw(client: Client, method: string, params: unknown): Promise<unknown> {
  return (client.call as (method: string, params: unknown) => Promise<unknown>)(method, params);
}
