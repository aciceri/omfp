// A job's end waits for its last notified lines; a thread stopped meanwhile is not started again to hear it.

import { expect, test } from "bun:test";
import type { ThreadEvent } from "@omfp/core";
import { Jobs } from "../../src/agent/operations.ts";
import { asking } from "../../src/capability.ts";
import { followAgentJobs } from "../../src/features/jobs/agents.ts";
import type { Job, JobEngine } from "../../src/features/jobs/engine.ts";
import type { KernelContext } from "../../src/kernel/context.ts";

/** A thread whose host runs until a `process` event says otherwise, recording the calls it gets. */
function setup() {
  const calls: string[] = [];
  const listeners: ((thread: unknown, event: ThreadEvent) => void)[] = [];
  let ended: (job: Job) => void = () => {};
  const thread = {
    id: "t1",
    hostState: "running",
    push: () => {},
    agent: asking(Jobs, async (method) => {
      calls.push(method);
      return null;
    }),
    offers: (key: string) => Object.hasOwn(Jobs, key),
  };
  const k = {
    threads: { get: () => thread, onEvent: (listener: (typeof listeners)[number]) => listeners.push(listener) },
    onStop: () => {},
    log: () => {},
  } as unknown as KernelContext;
  const engine = {
    onOutput: () => {},
    onEnded: (listener: typeof ended) => (ended = listener),
  } as unknown as JobEngine;
  const gate = Promise.withResolvers<void>();
  followAgentJobs(k, engine, () => gate.promise);
  const job = {
    id: "j1",
    startedBy: "t1",
    toolCallId: "c1",
    finished: true,
    killed: false,
    log: {
      state: {
        job: { command: "true", status: { state: "exited", code: 0 } },
        text: () => "",
        lineCount: 0,
      },
    },
  } as unknown as Job;
  const stop = () => {
    thread.hostState = "stopped";
    for (const listener of listeners) listener(thread, { kind: "process", state: { state: "stopped" } } as ThreadEvent);
  };
  return { calls, thread, end: () => ended(job), release: gate.resolve, stop };
}

// spec: AGT-324
test("an end told once its notices settle reaches the running host", async () => {
  const { calls, end, release } = setup();
  end();
  release();
  await Bun.sleep(0);
  expect(calls).toEqual(["thread.background_ended"]);
});

// spec: AGT-324
test("a thread stopped, or restarted, before its job's notices settle is not told the end", async () => {
  for (const restart of [false, true]) {
    const { calls, thread, end, release, stop } = setup();
    end();
    stop();
    if (restart) thread.hostState = "running";
    release();
    await Bun.sleep(0);
    expect(calls).toEqual([]);
  }
});
