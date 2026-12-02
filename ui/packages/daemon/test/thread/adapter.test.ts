// A real pi session runs in-process with a faux model; every adapted event must decode with `@omfp/core`'s decoders
// and fold, through its reducer, into the transcript a window shows.

import { afterEach, beforeEach, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { isObject, replay, type ThreadEvent } from "@omfp/core";
import type { EvalParams } from "../../src/contracts.ts";
import { EventAdapter, extensionErrorEvent, historyEvent } from "../../src/pi/adapter.ts";
import { bindThreadSession, createThreadSession } from "../../src/pi/session.ts";
import { EVAL_CALL } from "../fixtures/faux-eval.ts";
import { decodeEvent, PiSandbox, transcript } from "./support.ts";

const SCRIPT = fileURLToPath(new URL("../fixtures/faux-eval.ts", import.meta.url));

let sandbox: PiSandbox;

beforeEach(() => {
  sandbox = new PiSandbox();
});

afterEach(() => {
  sandbox.dispose();
});

const EXPECTED = [
  "user: What is 1 + 1?",
  `assistant: Let me check. | call omfp_eval ${JSON.stringify(EVAL_CALL)}`,
  "toolResult: 2",
  "assistant: The answer is 2.",
];

test("a prompt with a tool call folds into the transcript and the thread settles", async () => {
  const evals: EvalParams[] = [];
  const { session, ready } = await createThreadSession(sandbox.init(SCRIPT), {
    evaluate: async (params) => {
      evals.push(params);
      return { output: "2" };
    },
  });
  expect(ready.resumed).toBe(false);
  const events: ThreadEvent[] = [historyEvent(ready, session.messages)];
  const adapter = new EventAdapter();
  const settled = Promise.withResolvers<void>();
  session.subscribe((event) => {
    const adapted = adapter.adapt(event);
    if (adapted !== undefined) events.push(adapted);
    if (event.type === "agent_settled") settled.resolve();
  });
  await bindThreadSession(session, (error) => events.push(extensionErrorEvent(error)));
  await session.prompt("What is 1 + 1?");
  await settled.promise;
  session.dispose();

  for (const event of events) decodeEvent(event);
  expect(evals).toEqual([EVAL_CALL]);

  const state = replay(events);
  expect(transcript(state)).toEqual(EXPECTED);
  expect(state.notices).toEqual([]);
  expect(state.settled).toBe(true);
  expect(state.streaming).toBeNull();
  expect(state.session).toEqual({ session_id: ready.sessionId, session_file: ready.sessionFile, resumed: false });
  expect(state.tools.map(({ tool_name, status, args, result }) => ({ tool_name, status, args, result }))).toEqual([
    {
      tool_name: "omfp_eval",
      status: "succeeded",
      args: EVAL_CALL,
      result: { content: [{ type: "text", text: "2" }], details: {} },
    },
  ]);

  // The deltas rebuild each assistant reply before its `message_end` replaces it.
  for (const [index, event] of events.entries()) {
    if (event.kind !== "omp") continue;
    const frame = event.frame;
    if (!isObject(frame) || frame.type !== "message_end" || !isObject(frame.message)) continue;
    if (frame.message.role !== "assistant") continue;
    const streaming = replay(events.slice(0, index)).streaming;
    expect<unknown>(streaming?.message.content).toEqual(frame.message.content);
  }
});

test("events the reducer shows outside the transcript decode as omp's frames", () => {
  const adapter = new EventAdapter();
  const events = [
    adapter.adapt({ type: "queue_update", steering: ["now"], followUp: ["later"] }),
    adapter.adapt({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 1000, errorMessage: "overloaded" }),
    adapter.adapt({ type: "auto_retry_end", success: false, attempt: 3, finalError: "overloaded" }),
    adapter.adapt({ type: "compaction_start", reason: "threshold" }),
    adapter.adapt({
      type: "compaction_end",
      reason: "threshold",
      result: { summary: "s", firstKeptEntryId: "e1", tokensBefore: 10 },
      aborted: false,
      willRetry: false,
    }),
    adapter.adapt({ type: "compaction_start", reason: "manual" }),
    adapter.adapt({ type: "compaction_end", reason: "manual", result: undefined, aborted: true, willRetry: false }),
    extensionErrorEvent({ extensionPath: "<inline:omfp>", event: "session_start", error: "boom" }),
  ].filter((event) => event !== undefined);
  expect(events).toHaveLength(8);
  for (const event of events) decodeEvent(event);
  const state = replay(events);
  expect(state.queue).toEqual({ steering: ["now"], follow_up: ["later"], live_steered: 0 });
  expect(state.notices.map((notice) => notice.frame.type)).toEqual([
    "auto_retry_start",
    "auto_retry_end",
    "auto_compaction_start",
    "auto_compaction_end",
    "manual_compaction_start",
    "manual_compaction_end",
    "extension_error",
  ]);
});
