/**
 * pi's session events as inputs of the `@omfp/core` thread reducer (#396). pi descends from omp, so most events
 * become the omp RPC frame of the same name (`{ kind: "omp", frame }`), reshaped where the two differ:
 *
 * - `message_start`/`message_update`/`message_end` get a `messageId` shared by the three, as omp's do. An update
 *   carries only its delta, as in omp's `messageUpdates: "delta"` mode: `message` shrinks to `{ role: "assistant" }`,
 *   `partial` is dropped, and a `*_start` carries the block's shell as `block`. pi's own `start`, `done` and `error`
 *   updates are dropped: `message_start` and `message_end` carry the same message.
 * - `queue_update` gets omp's `liveSteered` (0: pi does not report it).
 * - `agent_settled` becomes `session_settled`; compaction and retry events become omp's `manual_`/`auto_` variants.
 * - pi's `system` messages (the system prompt and its changes) are dropped, from events and history alike.
 * - Dropped as of no use to the reducer: `agent_end`, `turn_start`, `turn_end`, `entry_appended`,
 *   `session_info_changed`, `thinking_level_changed`, `summarization_retry_*`, `bash_execution_update`, and the
 *   tool events of calls a tool made itself (`parentToolCallId`), which have no place in the transcript yet.
 */

import type { AgentSession, AgentSessionEvent, ExtensionError } from "@earendil-works/pi-coding-agent";
import type { AgentMessage, JsonObject, ThreadEvent } from "@omfp/core";
import type { ThreadReady } from "../contracts.ts";

/** A message of pi's transcript. */
export type PiMessage = AgentSession["messages"][number];

type PiCompactionResult = Extract<AgentSessionEvent, { type: "compaction_end" }>["result"];

/** Turns one session's events into reducer events; keeps the id of the message being streamed. */
export class EventAdapter {
  private messageId: string | undefined;

  /** The reducer event of `event`, or `undefined` when it has none. */
  adapt(event: AgentSessionEvent): ThreadEvent | undefined {
    switch (event.type) {
      case "agent_start":
        return omp({ type: "agent_start" });
      case "agent_settled":
        return omp({ type: "session_settled" });
      case "message_start": {
        if (event.message.role === "system") return undefined;
        this.messageId = crypto.randomUUID();
        return omp({ type: "message_start", message: event.message, messageId: this.messageId });
      }
      case "message_update":
        return this.update(event);
      case "message_end": {
        if (event.message.role === "system") return undefined;
        const messageId = this.messageId ?? crypto.randomUUID();
        this.messageId = undefined;
        return omp({ type: "message_end", message: event.message, messageId });
      }
      case "tool_execution_start":
      case "tool_execution_update":
      case "tool_execution_end": {
        if (event.parentToolCallId !== undefined) return undefined;
        return omp({ ...event });
      }
      case "queue_update":
        return omp({
          type: "queue_update",
          steering: [...event.steering],
          followUp: [...event.followUp],
          liveSteered: 0,
        });
      case "auto_retry_start":
        return omp({
          type: "auto_retry_start",
          attempt: event.attempt,
          maxAttempts: event.maxAttempts,
          delayMs: event.delayMs,
          errorMessage: event.errorMessage,
        });
      case "auto_retry_end":
        return omp({
          type: "auto_retry_end",
          success: event.success,
          attempt: event.attempt,
          ...(event.finalError === undefined ? {} : { finalError: event.finalError }),
        });
      case "compaction_start":
        return event.reason === "manual"
          ? omp({ type: "manual_compaction_start" })
          : omp({ type: "auto_compaction_start", reason: event.reason, action: "context-full" });
      case "compaction_end": {
        const outcome = {
          aborted: event.aborted,
          ...(event.result === undefined ? {} : { result: compactionResult(event.result) }),
          ...(event.errorMessage === undefined ? {} : { errorMessage: event.errorMessage }),
        };
        return event.reason === "manual"
          ? omp({ type: "manual_compaction_end", ...outcome })
          : omp({ type: "auto_compaction_end", action: "context-full", willRetry: event.willRetry, ...outcome });
      }
      default:
        return undefined;
    }
  }

  private update(event: Extract<AgentSessionEvent, { type: "message_update" }>): ThreadEvent | undefined {
    const update = event.assistantMessageEvent;
    switch (update.type) {
      case "start":
      case "done":
      case "error":
        return undefined;
      default: {
        const { partial, ...delta } = update;
        const block =
          update.type === "text_start" || update.type === "thinking_start" || update.type === "toolcall_start"
            ? partial.content[update.contentIndex]
            : undefined;
        return omp({
          type: "message_update",
          assistantMessageEvent: block === undefined ? delta : { ...delta, block },
          message: { role: "assistant" },
          ...(this.messageId === undefined ? {} : { messageId: this.messageId }),
        });
      }
    }
  }
}

/** The `history` event of a session that just started: its transcript without pi's `system` messages. */
export function historyEvent(ready: ThreadReady, messages: readonly PiMessage[]): ThreadEvent {
  return {
    kind: "history",
    session: { session_id: ready.sessionId, session_file: ready.sessionFile, resumed: ready.resumed },
    // pi's messages are omp's records under the same roles (`AgentMessage` is an open record of each).
    messages: messages.filter((message) => message.role !== "system") as unknown as AgentMessage[],
  };
}

/**
 * A failed prompt as the reducer shows a failed model reply: an assistant message with `stopReason: "error"`. It is
 * not part of the session, so a resumed session does not show it again.
 */
export function promptFailureEvent(errorMessage: string): ThreadEvent {
  return omp({
    type: "message_end",
    message: { role: "assistant", content: [], stopReason: "error", errorMessage, timestamp: Date.now() },
    messageId: crypto.randomUUID(),
  });
}

/** An error an extension threw, as omp's `extension_error` frame. */
export function extensionErrorEvent(error: ExtensionError): ThreadEvent {
  return omp({ type: "extension_error", extensionPath: error.extensionPath, event: error.event, error: error.error });
}

function compactionResult(result: NonNullable<PiCompactionResult>): Record<string, unknown> {
  return {
    summary: result.summary,
    firstKeptEntryId: result.firstKeptEntryId,
    tokensBefore: result.tokensBefore,
    ...(result.details === undefined ? {} : { details: result.details }),
  };
}

/** An omp frame; pi's events are JSON (structured clone and the session file carry them as such). */
function omp(frame: Record<string, unknown>): ThreadEvent {
  return { kind: "omp", frame: frame as JsonObject };
}
