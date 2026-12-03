/** Helpers shared by the reducer tests: event builders and a corpus of pi events shaped as the daemon sends them. */

import type { AgentMessage, AssistantMessage, JsonObject, JsonValue, ThreadEvent, ThreadState } from "../src/index.ts";

/**
 * A `ThreadEvent` from JSON, as the daemon sends it. Not checked here: `reduce` validates its input at runtime.
 */
export function event(value: unknown): ThreadEvent {
  return value as ThreadEvent;
}

/** A `ThreadEvent` of kind `pi` wrapping the pi session event `value`. */
export function pi(value: JsonValue): ThreadEvent {
  return event({ kind: "pi", event: value });
}

export function userMessage(text: string, timestamp = 1): JsonObject {
  return { role: "user", content: [{ type: "text", text }], timestamp };
}

export function assistantMessage(text: string, timestamp = 2): JsonObject {
  return { role: "assistant", content: [{ type: "text", text }], stopReason: "stop", timestamp };
}

/** A `message_update` carrying `update` as its `assistantMessageEvent`, stripped as the daemon sends it. */
export function update(assistantEvent: JsonObject): ThreadEvent {
  return pi({ type: "message_update", assistantMessageEvent: assistantEvent });
}

/**
 * A whole prompt as the daemon forwards pi's events for it: a reply streaming thinking, text and a `bash` call that
 * becomes a background job, its tool run, the result, a queue change, a retry, a compaction and the final reply.
 */
export function conversation(): ThreadEvent[] {
  const call = { type: "toolCall", id: "call_1", name: "bash", arguments: { command: "make" } };
  const reply: JsonObject = {
    role: "assistant",
    content: [{ type: "thinking", thinking: "Plan" }, { type: "text", text: "Building." }, call],
    stopReason: "toolUse",
    timestamp: 10,
  };
  const job = (state: string, text: string): JsonObject => ({
    content: [{ type: "text", text }],
    details: { async: { state, jobId: "bg_1" } },
  });
  return [
    event({ kind: "process", state: { state: "running" } }),
    event({ kind: "history", session: { session_id: "s1", resumed: false }, messages: [] }),
    pi({ type: "agent_start" }),
    pi({ type: "message_start", message: userMessage("build it", 9) }),
    pi({ type: "message_end", message: userMessage("build it", 9) }),
    pi({ type: "message_start", message: { role: "assistant", content: [], stopReason: "pending", timestamp: 10 } }),
    update({ type: "thinking_start", contentIndex: 0, block: { type: "thinking", thinking: "" } }),
    update({ type: "thinking_delta", contentIndex: 0, delta: "Pl" }),
    update({ type: "thinking_delta", contentIndex: 0, delta: "an" }),
    update({ type: "thinking_end", contentIndex: 0, content: "Plan" }),
    update({ type: "text_start", contentIndex: 1, block: { type: "text", text: "" } }),
    update({ type: "text_delta", contentIndex: 1, delta: "Build" }),
    update({ type: "text_delta", contentIndex: 1, delta: "ing." }),
    update({ type: "text_end", contentIndex: 1, content: "Building." }),
    update({
      type: "toolcall_start",
      contentIndex: 2,
      block: { type: "toolCall", id: "call_1", name: "bash", arguments: {} },
    }),
    update({ type: "toolcall_delta", contentIndex: 2, delta: '{"command":' }),
    update({ type: "toolcall_delta", contentIndex: 2, delta: '"make"}' }),
    update({ type: "toolcall_end", contentIndex: 2, toolCall: call }),
    pi({ type: "message_end", message: reply }),
    pi({ type: "tool_execution_start", toolCallId: "call_1", toolName: "bash", args: { command: "make" } }),
    pi({
      type: "tool_execution_end",
      toolCallId: "call_1",
      toolName: "bash",
      result: job("running", "Background job bg_1 started"),
      isError: false,
    }),
    pi({
      type: "message_end",
      message: {
        role: "toolResult",
        toolCallId: "call_1",
        toolName: "bash",
        content: [{ type: "text", text: "Background job bg_1 started" }],
        isError: false,
        timestamp: 11,
      },
    }),
    pi({ type: "queue_update", steering: ["also test"], followUp: [] }),
    pi({ type: "tool_execution_update", toolCallId: "call_1", toolName: "bash", partialResult: job("running", "cc") }),
    pi({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 100, errorMessage: "overloaded" }),
    pi({ type: "auto_retry_end", success: true, attempt: 1 }),
    pi({ type: "queue_update", steering: [], followUp: [] }),
    pi({ type: "message_start", message: userMessage("also test", 12) }),
    pi({ type: "message_end", message: userMessage("also test", 12) }),
    pi({ type: "compaction_start", reason: "threshold" }),
    pi({
      type: "compaction_end",
      reason: "threshold",
      result: { summary: "s", firstKeptEntryId: "e1", tokensBefore: 1000 },
      aborted: false,
      willRetry: false,
    }),
    pi({ type: "message_start", message: { role: "assistant", content: [], stopReason: "pending", timestamp: 13 } }),
    update({ type: "text_start", contentIndex: 0, block: { type: "text", text: "" } }),
    update({ type: "text_delta", contentIndex: 0, delta: "Done." }),
    update({ type: "text_end", contentIndex: 0, content: "Done." }),
    pi({ type: "message_end", message: assistantMessage("Done.", 13) }),
    pi({
      type: "tool_execution_update",
      toolCallId: "call_1",
      toolName: "bash",
      partialResult: job("completed", "ok"),
    }),
    pi({ type: "agent_settled", aborted: false }),
  ];
}

/** Concatenated text blocks of an assistant message. */
export function assistantText(message: AssistantMessage): string {
  return (message.content ?? []).map((block) => (block.type === "text" ? (block.text ?? "") : "")).join("");
}

/** Concatenated text of any user or assistant message. */
export function messageText(message: AgentMessage): string {
  switch (message.role) {
    case "assistant":
      return assistantText(message);
    case "user":
      if (typeof message.content === "string") {
        return message.content;
      }
      return (message.content ?? []).map((block) => (block.type === "text" ? (block.text ?? "") : "")).join("");
    default:
      return "";
  }
}

/** Text of the streaming message, or `undefined` when nothing streams. */
export function streamingText(state: ThreadState): string | undefined {
  return state.streaming === null ? undefined : assistantText(state.streaming.message);
}

/** `value` with every object's keys sorted recursively. */
function sorted(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sorted);
  }
  if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    return Object.fromEntries(entries.map(([key, item]) => [key, sorted(item)]));
  }
  return value;
}

/** Canonical JSON text of `value`: keys sorted, compact. */
export function canonical(value: unknown): string {
  return JSON.stringify(sorted(value));
}

/** Freezes `value` and everything reachable from it, so any later mutation throws. */
export function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const item of Object.values(value)) {
      deepFreeze(item);
    }
  }
  return value;
}
