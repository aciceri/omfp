// The idle reaper on fake thread hosts and a manual clock: a host nobody watches and with nothing to do is stopped
// once unused for the idle timeout, counted from its last use, and starts again on demand; watching subscriptions
// hold it, kept ones (`watch: false`) do not, `watch` switches on the live subscription; a running turn, a dialog, a
// subagent or a background job of its agent hold it too.

import { afterEach, expect, test } from "bun:test";
import type { ServerFrame } from "@omfp/protocol";
import type { CallContext } from "../../src/kernel/context.ts";
import { resultOf, within } from "../kernel/support.ts";
import { cleanup } from "../threads/support.ts";
import { answered, created, IDLE_MS, lifecycle, ORIGIN, transcript, untilThread } from "./support.ts";

afterEach(cleanup);

// spec: DMN-034
// spec: DMN-374
// spec: DMN-070
test("an unwatched, settled host is stopped after the idle timeout and starts again on demand", async () => {
  const life = await lifecycle();
  const thread = await created(life, "hello");
  await answered(life.k, thread, 2);

  life.clock.set(ORIGIN + IDLE_MS - 1);
  expect(thread.hostState).toBe("running");
  life.clock.set(ORIGIN + IDLE_MS);
  expect(thread.hostState).toBe("stopped");
  expect(thread.state.process).toEqual({ state: "stopped" });
  expect(thread.row.interruptedAt).toBeNull();

  resultOf(await life.raw.request("thread.prompt", { threadId: thread.id, text: "again" }));
  const again = "assistant: echo: again";
  await untilThread(life.k, thread, "the answer", (t) => t.state.settled && transcript(t).at(-1) === again);
  expect(thread.hostState).toBe("running");
  // The fake host starts every session empty: the real host's resume is in `restore.test.ts`.
  expect(transcript(thread)).toEqual(["user: again", again]);
});

// spec: DMN-034
// spec: PRT-025
test("a watched host is kept; the timeout counts from when the last watcher left", async () => {
  const life = await lifecycle();
  const thread = await created(life, "hello");
  await answered(life.k, thread, 2);
  const topic = `thread/${thread.id}`;
  resultOf(await life.raw.request("subscribe", { topic }));

  life.clock.set(ORIGIN + 10 * IDLE_MS);
  expect(thread.hostState).toBe("running");
  resultOf(await life.raw.request("unsubscribe", { topic }));
  life.clock.set(ORIGIN + 11 * IDLE_MS - 1);
  expect(thread.hostState).toBe("running");
  life.clock.set(ORIGIN + 11 * IDLE_MS);
  expect(thread.hostState).toBe("stopped");
});

// spec: PRT-222
// spec: PRT-223
// spec: DMN-356
test("a kept subscription holds no host and receives its stop; watching again holds it", async () => {
  const life = await lifecycle();
  const thread = await created(life, "hello");
  await answered(life.k, thread, 2);
  const topic = `thread/${thread.id}`;
  resultOf(await life.raw.request("subscribe", { topic, watch: false }));
  resultOf(await life.raw.request("watch", { topic, watch: true }));

  life.clock.set(ORIGIN + 10 * IDLE_MS);
  expect(thread.hostState).toBe("running");
  resultOf(await life.raw.request("watch", { topic, watch: false }));
  life.clock.set(ORIGIN + 11 * IDLE_MS);
  expect(thread.hostState).toBe("stopped");
  const stopped = (frame: ServerFrame) =>
    frame.type === "event" &&
    frame.topic === topic &&
    JSON.stringify(frame.event) === JSON.stringify({ kind: "process", state: { state: "stopped" } });
  await life.raw.next("the kept subscription to receive the stop", stopped);
});

// spec: DMN-365
test("a stopped thread nothing follows forgets its conversation a timeout later; its summary stays", async () => {
  const life = await lifecycle();
  const followed = await created(life, "hello");
  const dormant = await created(life, "hello");
  for (const thread of [followed, dormant]) await answered(life.k, thread, 2);
  resultOf(await life.raw.request("subscribe", { topic: `thread/${followed.id}`, watch: false }));
  life.clock.set(ORIGIN + IDLE_MS);
  expect([followed.hostState, dormant.hostState]).toEqual(["stopped", "stopped"]);
  const summary = dormant.summary();
  const log = dormant.log;

  life.clock.set(ORIGIN + 2 * IDLE_MS - 1);
  expect(dormant.log).toBe(log);
  life.clock.set(ORIGIN + 2 * IDLE_MS);
  expect(dormant.log).not.toBe(log);
  expect(dormant.state.transcript).toEqual([]);
  expect(dormant.summary()).toEqual(summary);
  // The kept subscription holds its thread's conversation.
  expect(transcript(followed)).toEqual(["user: hello", "assistant: echo: hello"]);
});

// spec: PRT-222
// spec: PRT-223
test("`watch` needs a live subscription, and only a thread's can be kept without watching", async () => {
  const life = await lifecycle();
  const thread = await created(life, "hello");
  const failure = async (method: string, params: unknown) => {
    const response = await life.raw.request(method, params);
    return response.ok ? undefined : response.error.code;
  };
  expect(await failure("watch", { topic: `thread/${thread.id}`, watch: false })).toBe("not_found");
  expect(await failure("subscribe", { topic: "index", watch: false })).toBe("bad_request");
  resultOf(await life.raw.request("subscribe", { topic: "index" }));
  expect(await failure("watch", { topic: "index", watch: false })).toBe("bad_request");
  expect(await failure("watch", { topic: "index", watch: true })).toBeUndefined();
  expect(await failure("watch", { topic: "index" })).toBe("bad_request");
});

// spec: DMN-034
// spec: DMN-103
test("a running turn, a dialog, a live session or a running subagent keeps an unwatched host", async () => {
  const life = await lifecycle();
  const thread = await created(life, "hello");
  await answered(life.k, thread, 2);
  let now = ORIGIN;
  /** Holds the host while `hold` lasts, then lets it go a timeout after `release`. */
  const holds = (hold: () => void, release: () => void) => {
    hold();
    now += 10 * IDLE_MS;
    life.clock.set(now);
    expect(thread.hostState).toBe("running");
    release();
  };
  holds(
    () => thread.push({ kind: "pi", event: { type: "agent_start" } }),
    () => thread.push({ kind: "pi", event: { type: "agent_settled", aborted: false } }),
  );
  holds(
    () =>
      thread.push({
        kind: "interaction",
        request: { method: "confirm", id: "dialog", title: "Sure?", message: "Really?" },
      }),
    () => thread.push({ kind: "interaction_cancelled", id: "dialog" }),
  );
  holds(
    () => thread.push({ kind: "live_session", owner: { client: "test", connection: 1 } }),
    () => thread.push({ kind: "live_session", owner: null }),
  );
  const subagent = { id: "sub", agent: "task", agentSource: "bundled" as const, index: 0 };
  holds(
    () => thread.push({ kind: "subagent_lifecycle", payload: { ...subagent, status: "started" } }),
    () => thread.push({ kind: "subagent_lifecycle", payload: { ...subagent, status: "completed" } }),
  );
  now += IDLE_MS;
  life.clock.set(now);
  expect(thread.hostState).toBe("stopped");
});

// spec: DMN-034
// spec: AGT-324
test("a running background job of its agent keeps an unwatched host until it ends", async () => {
  // The fake host has no handler for the job's end: the failed call, logged, is the last use of the thread.
  const told = Promise.withResolvers<void>();
  const life = await lifecycle({
    log: (line) => {
      if (line.includes("cannot tell its agent job")) told.resolve();
    },
  });
  const thread = await created(life, "hello");
  await answered(life.k, thread, 2);
  const agent: CallContext = {
    client: `thread/${thread.id}`,
    connection: null,
    principal: { kind: "agent", threadId: thread.id },
  };
  const job = (await life.k.methods.call(
    "jobs.start",
    { workspaceId: life.workspaceId, command: "sleep 30" },
    agent,
  )) as { id: string };
  life.clock.set(ORIGIN + 10 * IDLE_MS);
  expect(thread.hostState).toBe("running");

  resultOf(await life.raw.request("jobs.kill", { jobId: job.id }));
  await within("the job's end told to the agent", told.promise);
  life.clock.set(life.clock.now() + IDLE_MS);
  expect(thread.hostState).toBe("stopped");
});

// spec: DMN-034
test("an idle timeout of 0 never stops a host", async () => {
  const life = await lifecycle({ idleTimeoutMs: 0 });
  const thread = await created(life, "hello");
  await answered(life.k, thread, 2);
  life.clock.set(ORIGIN + 1000 * IDLE_MS);
  expect(thread.hostState).toBe("running");
});
