// A real pi session runs in-process with a faux model; every forwarded event must decode with `@omfp/core`'s decoders
// and fold, through its reducer, into the transcript a window shows.

import { afterEach, beforeEach, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { replay, type ThreadEvent } from "@omfp/core";
import { readNotice, readRequest } from "../../src/capability.ts";
import { type EvalParams, KernelRequests } from "../../src/contracts.ts";
import { extensionErrorEvent, historyEvent, piEvent } from "../../src/pi/adapter.ts";
import type { ThreadHostContext } from "../../src/pi/feature.ts";
import { evalFeature } from "../../src/pi/features/eval.ts";
import { bindThreadSession, createThreadSession } from "../../src/pi/session.ts";
import { Endpoint } from "../../src/rpc.ts";
import { AgentTelemetry } from "../../src/telemetry/agent.ts";
import { EVAL_CALL } from "../fixtures/faux-eval.ts";
import { PiSandbox, transcript } from "./support.ts";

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
  // The kernel side of the host's port: it answers `omfp_eval`.
  const kernel: Endpoint = new Endpoint({ postMessage: (message) => queueMicrotask(() => endpoint.receive(message)) });
  const endpoint: Endpoint = new Endpoint({ postMessage: (message) => queueMicrotask(() => kernel.receive(message)) });
  kernel.handle(KernelRequests.eval.name, async (params) => {
    evals.push(readRequest(KernelRequests.eval, structuredClone(params)));
    return { output: "2" };
  });
  const events: ThreadEvent[] = [];
  // Copy on send, as a real worker port does, before reading the event on the kernel side.
  const record = (event: ThreadEvent) => events.push(readNotice(structuredClone(event)));
  const host: ThreadHostContext = {
    init: sandbox.init(SCRIPT),
    endpoint,
    emit: record,
    callKernel: () => Promise.reject(new Error("no kernel.call here")),
    session: () => session,
    telemetry: new AgentTelemetry(
      sandbox.init(SCRIPT),
      () => undefined,
      () => [],
    ),
  };
  const { session, ready } = await createThreadSession(host, [evalFeature]);
  expect(ready.resumed).toBe(false);
  record(historyEvent(ready, session.messages));
  const settled = Promise.withResolvers<void>();
  session.subscribe((event) => {
    const forwarded = piEvent(event);
    if (forwarded !== undefined) record(forwarded);
    if (event.type === "agent_settled") settled.resolve();
  });
  await bindThreadSession(session, (error) => record(extensionErrorEvent(error)));
  await session.prompt("What is 1 + 1?");
  await settled.promise;
  session.dispose();

  expect(evals).toEqual([EVAL_CALL]);
  expect(Object.isFrozen(evals[0])).toBe(true);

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
    if (event.kind !== "pi") continue;
    const forwarded = event.event;
    if (forwarded.type !== "message_end" || forwarded.message.role !== "assistant") continue;
    const streaming = replay(events.slice(0, index)).streaming;
    expect<unknown>(streaming?.message.content).toEqual(forwarded.message.content);
    expect(streaming?.message_id).toBe(String(forwarded.message.timestamp));
  }
  // Updates are stripped of pi's partial message; a block's start carries the block it opened.
  const updates = events.flatMap((event) =>
    event.kind === "pi" && event.event.type === "message_update" ? [event.event] : [],
  );
  expect(updates.length).toBeGreaterThan(0);
  for (const update of updates) {
    expect(update.message).toBeUndefined();
    expect(update.assistantMessageEvent.partial).toBeUndefined();
    expect(update.assistantMessageEvent.type.endsWith("_start")).toBe(update.assistantMessageEvent.block !== undefined);
  }
});

test("events the reducer shows outside the transcript are forwarded as pi sends them", () => {
  const events = [
    piEvent({ type: "queue_update", steering: ["now"], followUp: ["later"] }),
    piEvent({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 1000, errorMessage: "overloaded" }),
    piEvent({ type: "auto_retry_end", success: false, attempt: 3, finalError: "overloaded" }),
    piEvent({ type: "compaction_start", reason: "threshold" }),
    piEvent({
      type: "compaction_end",
      reason: "threshold",
      result: { summary: "s", firstKeptEntryId: "e1", tokensBefore: 10 },
      aborted: false,
      willRetry: false,
    }),
    piEvent({ type: "compaction_start", reason: "manual" }),
    piEvent({ type: "compaction_end", reason: "manual", result: undefined, aborted: true, willRetry: false }),
    extensionErrorEvent({ extensionPath: "<inline:omfp>", event: "session_start", error: "boom" }),
  ]
    .filter((event) => event !== undefined)
    .map(readNotice);
  expect(events).toHaveLength(8);
  const state = replay(events);
  expect(state.queue).toEqual({ steering: ["now"], follow_up: ["later"] });
  expect(state.notices.map((notice) => notice.frame.type)).toEqual([
    "auto_retry_start",
    "auto_retry_end",
    "compaction_start",
    "compaction_end",
    "compaction_start",
    "compaction_end",
    "extension_error",
  ]);
});
