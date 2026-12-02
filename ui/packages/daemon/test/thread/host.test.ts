// The thread host runs in a real supervised worker with a faux model loaded from a fixture module; the kernel side is
// the test: it answers `omfp_eval` and folds the host's notices with the `@omfp/core` reducer.

import { afterEach, beforeEach, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { isObject, replay, type ThreadEvent } from "@omfp/core";
import {
  type EvalParams,
  type EvalResult,
  KernelMethodsForThreads,
  type PromptAccepted,
  type ThreadInit,
  ThreadMethods,
  ThreadNotices,
  type ThreadReady,
} from "../../src/contracts.ts";
import { Host } from "../../src/supervisor.ts";
import { EVAL_CALL } from "../fixtures/faux-eval.ts";
import { decodeEvent, PiSandbox, summary, transcript } from "./support.ts";

const SCRIPT = fileURLToPath(new URL("../fixtures/faux-eval.ts", import.meta.url));

let sandbox: PiSandbox;
const hosts: Host[] = [];

beforeEach(() => {
  sandbox = new PiSandbox();
});

afterEach(() => {
  for (const host of hosts.splice(0)) host.stop();
  sandbox.dispose();
});

/** A thread host whose notices are collected; `settled` resolves at the first `session_settled`. */
function thread(init: ThreadInit, evaluate: (params: EvalParams) => EvalResult) {
  const events: ThreadEvent[] = [];
  const settled = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<ThreadReady>();
  const host = new Host(
    {
      name: "thread/test",
      entry: new URL("../../src/hosts/thread.ts", import.meta.url),
      init,
      deadlineMs: 10_000,
      heartbeatMs: 1_000,
      maxRestarts: 0,
      restartWindowMs: 60_000,
    },
    {
      attach(endpoint) {
        endpoint.handle(KernelMethodsForThreads.eval, (params) => evaluate(params as EvalParams));
        endpoint.onNotice(ThreadNotices.event, (payload) => {
          const event = payload as ThreadEvent;
          events.push(event);
          if (event.kind === "omp" && isObject(event.frame) && event.frame.type === "session_settled")
            settled.resolve();
        });
      },
      started: (value) => ready.resolve(value as ThreadReady),
    },
  );
  hosts.push(host);
  return { host, events, settled: settled.promise, ready: ready.promise };
}

const EXPECTED = [
  "user: What is 1 + 1?",
  `assistant: Let me check. | call omfp_eval ${JSON.stringify(EVAL_CALL)}`,
  "toolResult: 2 from the workspace",
  "assistant: The answer is 2 from the workspace.",
];

test("a prompt runs in the host, its eval reaches the kernel, and a new host resumes the session", async () => {
  const init = sandbox.init(SCRIPT);
  const evals: EvalParams[] = [];
  const first = thread(init, (params) => {
    evals.push(params);
    return { output: "2 from the workspace" };
  });
  await first.host.start();
  const ready = await first.ready;
  expect(ready.resumed).toBe(false);
  expect(first.events).toEqual([
    {
      kind: "history",
      session: { session_id: ready.sessionId, session_file: ready.sessionFile, resumed: false },
      messages: [],
    },
  ]);

  const accepted = (await first.host.call(ThreadMethods.prompt, { text: "What is 1 + 1?" })) as PromptAccepted;
  expect(typeof accepted.promptId).toBe("string");
  await first.settled;
  for (const event of first.events) decodeEvent(event);
  expect(evals).toEqual([EVAL_CALL]);
  const state = replay(first.events);
  expect(transcript(state)).toEqual(EXPECTED);
  expect(state.settled).toBe(true);
  expect(state.notices).toEqual([]);
  expect(state.tools.map(({ tool_name, status }) => ({ tool_name, status }))).toEqual([
    { tool_name: "omfp_eval", status: "succeeded" },
  ]);
  first.host.stop();

  const second = thread(init, () => ({ output: "unused" }));
  await second.host.start();
  expect(await second.ready).toEqual({ ...ready, resumed: true });
  const [history, ...rest] = second.events;
  expect(rest).toEqual([]);
  if (history?.kind !== "history") throw new Error("the host sent no history");
  decodeEvent(history);
  expect(history.session).toEqual({ session_id: ready.sessionId, session_file: ready.sessionFile, resumed: true });
  expect(summary(history.messages)).toEqual(EXPECTED);
});
