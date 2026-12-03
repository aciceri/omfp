/**
 * pi's session events as inputs of the `@omfp/core` thread reducer (#396): `{ kind: "pi", event }` with the event as
 * pi emits it, filtered and stripped:
 *
 * - Forwarded: the kinds the reducer reads (`PiEvent` in `@omfp/core`): `agent_start`, `agent_settled`, the
 *   `message_*` and `tool_execution_*` events, `queue_update`, `compaction_*`, `auto_retry_*`. Dropped: `agent_end`,
 *   `turn_*`, `entry_appended`, `session_info_changed`, `thinking_level_changed`, `summarization_retry_*`,
 *   `bash_execution_update`, the tool events of calls a tool made itself (`parentToolCallId`), which have no place in
 *   the transcript yet, and pi's `system` messages (the system prompt and its changes), from events and history alike.
 * - `message_update` loses `message` and `assistantMessageEvent.partial`: both are the whole partial message, resent
 *   with every delta. A `*_start` carries the block it opened as `block` instead (pi's `partial.content[index]`: a tool
 *   call's `id` and `name`). pi's `start`, `done` and `error` updates are dropped: `message_start` and `message_end`
 *   carry the same message.
 */

import type { AgentSession, AgentSessionEvent, ExtensionError } from "@earendil-works/pi-coding-agent";
import type { AgentMessage, PiEvent, ThreadEvent } from "@omfp/core";
import type { ThreadReady } from "../contracts.ts";

/** A message of pi's transcript. */
export type PiMessage = AgentSession["messages"][number];

/** The reducer event of `event`, or `undefined` when the UI has no use for it. */
export function piEvent(event: AgentSessionEvent): ThreadEvent | undefined {
  switch (event.type) {
    case "agent_start":
    case "agent_settled":
    case "queue_update":
    case "compaction_start":
    case "compaction_end":
    case "auto_retry_start":
    case "auto_retry_end":
      return pi(event);
    case "message_start":
    case "message_end":
      return event.message.role === "system" ? undefined : pi(event);
    case "message_update":
      return messageUpdate(event.assistantMessageEvent);
    case "tool_execution_start":
    case "tool_execution_update":
    case "tool_execution_end":
      return event.parentToolCallId === undefined ? pi(event) : undefined;
    default:
      return undefined;
  }
}

type AssistantUpdate = Extract<AgentSessionEvent, { type: "message_update" }>["assistantMessageEvent"];

function messageUpdate(update: AssistantUpdate): ThreadEvent | undefined {
  switch (update.type) {
    case "start":
    case "done":
    case "error":
      return undefined;
    case "text_start":
    case "thinking_start":
    case "toolcall_start": {
      const { partial, ...start } = update;
      const block = partial.content[update.contentIndex];
      return pi({ type: "message_update", assistantMessageEvent: block === undefined ? start : { ...start, block } });
    }
    default: {
      const { partial: _partial, ...delta } = update;
      return pi({ type: "message_update", assistantMessageEvent: delta });
    }
  }
}

/** The `history` event of a session that just started: its transcript without pi's `system` messages. */
export function historyEvent(ready: ThreadReady, messages: readonly PiMessage[]): ThreadEvent {
  return {
    kind: "history",
    session: { session_id: ready.sessionId, session_file: ready.sessionFile, resumed: ready.resumed },
    // `@omfp/core`'s messages are pi's, as open records.
    messages: messages.filter((message) => message.role !== "system") as unknown as AgentMessage[],
  };
}

/**
 * A failed prompt as the reducer shows a failed model reply: pi's `message_end` of an assistant message with
 * `stopReason: "error"`. It is not part of the session, so a resumed session does not show it again.
 */
export function promptFailureEvent(errorMessage: string): ThreadEvent {
  return pi({
    type: "message_end",
    message: { role: "assistant", content: [], stopReason: "error", errorMessage, timestamp: Date.now() },
  });
}

/** An error an extension threw. */
export function extensionErrorEvent(error: ExtensionError): ThreadEvent {
  return {
    kind: "extension_error",
    error: { extensionPath: error.extensionPath, event: error.event, error: error.error },
  };
}

/** A pi event; pi's events are JSON (structured clone and the session file carry them as such). */
function pi(event: object): ThreadEvent {
  return { kind: "pi", event: event as PiEvent };
}
