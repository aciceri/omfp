// One projection for native turns and original v1 replays (ARC-006, ARC-013).
import { expect, test } from "bun:test";
import {
  activity,
  agentEvent,
  decode,
  emptyThreadState,
  reduce,
  updateOf,
  wireEvent,
  workerEvent,
} from "../src/index.ts";

// spec: ARC-006, ARC-013
test("a native turn and the same v1 log build identical messages, queues, tools and settlement", () => {
  const stream = [
    { type: "agent_start" },
    { type: "queue_update", steering: [], followUp: ["next"] },
    { type: "message_end", message: { role: "user", content: "hello" } },
    { type: "tool_execution_start", toolName: "read", toolCallId: "c", args: { path: "a" } },
    { type: "tool_execution_end", toolName: "read", toolCallId: "c", durationMs: 4, isError: false },
    { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "hi" }] } },
    { type: "agent_settled", aborted: false },
  ] as const;
  let live = emptyThreadState(),
    replay = emptyThreadState();
  for (const entry of stream) {
    const legacy = { kind: "pi" as const, event: entry };
    const current = { kind: "agent" as const, event: entry };
    const accepted = workerEvent(current);
    expect(accepted).toEqual(legacy);
    expect(updateOf(accepted)).toEqual(current);
    expect(activity(legacy)).toEqual(entry);
    expect(wireEvent(agentEvent(entry))).toEqual(legacy);
    live = reduce(live, accepted);
    replay = reduce(replay, legacy);
    expect(live).toEqual(replay);
  }
  expect(live.transcript).toHaveLength(2);
  expect(live.tools[0]?.status).toBe("succeeded");
  expect(live.queue.follow_up).toEqual(["next"]);
  expect(live.settled).toBe(true);
});

// spec: ARC-013
test("a worker cannot publish process state, malformed tool or message identities, or invented activity", () => {
  for (const bad of [
    { kind: "process", state: { state: "running" } },
    { kind: "unknown", raw: true },
    { kind: "pi", event: { type: "message_end", message: { role: "system" } } },
    { kind: "agent", event: { type: "tool_execution_start", toolCallId: 0, toolName: "write" } },
    { kind: "agent", event: { type: "agent_settled", aborted: "yes" } },
    { kind: "agent", event: { type: "future" } },
    { kind: "history", session: { session_id: "s" }, messages: [] },
  ])
    expect(() => workerEvent(bad)).toThrow(decode.Invalid);
  const update = { kind: "interaction_cancelled", id: "i" } as const;
  expect(updateOf(workerEvent(update))).toEqual(update);
  expect(activity(update)).toBeUndefined();
});
