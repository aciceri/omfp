/**
 * The events any harness can produce (ARC-013). A typed event and its reader come from the same fields.
 * Only the v1 envelope calls these events "pi". The process lifecycle belongs to the supervisor.
 */
import { arrayOf, bool, type Decoder, fail, type Of, optional, str, struct, withDefault } from "./decode.ts";
import { resolution, sessionInfo, type ThreadEvent } from "./event.ts";
import { isObject } from "./json.ts";
import {
  agentMessage,
  assistantMessageEvent,
  autoRetryEndEvent,
  autoRetryStartEvent,
  availableSlashCommand,
  compactionEndEvent,
  compactionStartEvent,
  dialogRequest,
  extensionError,
  messageEvent,
  presentationRequest,
  queueUpdateEvent,
  toolExecutionEndEvent,
  toolExecutionStartEvent,
  toolExecutionUpdateEvent,
} from "./wire.ts";

const events = {
  agent_start: struct({}),
  agent_settled: struct({ aborted: withDefault(bool, false) }),
  message_start: messageEvent,
  message_update: struct({ assistantMessageEvent, message: optional(agentMessage) }),
  message_end: messageEvent,
  tool_execution_start: toolExecutionStartEvent,
  tool_execution_update: toolExecutionUpdateEvent,
  tool_execution_end: toolExecutionEndEvent,
  queue_update: queueUpdateEvent,
  compaction_start: compactionStartEvent,
  compaction_end: compactionEndEvent,
  auto_retry_start: autoRetryStartEvent,
  auto_retry_end: autoRetryEndEvent,
};

type Fields = Readonly<Record<string, Decoder<object>>>;
type Tagged<S extends Fields> = { [K in keyof S]: { type: K } & Of<S[K]> }[keyof S];
export type AgentEvent = Tagged<typeof events>;

export function agentEvent(value: unknown): AgentEvent {
  const type = isObject(value) ? value.type : undefined;
  if (typeof type !== "string" || !Object.hasOwn(events, type)) return fail();
  // Pair the tag with exactly the parser it selected.
  return { type, ...events[type as keyof typeof events](value) } as AgentEvent;
}

/** All producers share this single projection for readers of v1, including replay. */
export function wireEvent(event: AgentEvent): Extract<ThreadEvent, { kind: "pi" }> {
  return { kind: "pi", event };
}
export function activity(event: ThreadEvent): AgentEvent | undefined {
  return event.kind === "pi" ? event.event : undefined;
}

/** Workspace plugins opt in to provider-independent events with follow(..., { version: 2 }). */
export type ThreadUpdate = Exclude<ThreadEvent, { kind: "pi" }> | { kind: "agent"; event: AgentEvent };
export function updateOf(event: ThreadEvent): ThreadUpdate {
  return event.kind === "pi" ? { kind: "agent", event: event.event } : event;
}

const history = struct({ session: sessionInfo, messages: arrayOf(agentMessage) });
const commands = arrayOf(availableSlashCommand);
/** The private worker channel is stricter than replay. A worker cannot publish an exit or address a window. */
export function workerEvent(input: unknown): ThreadEvent {
  if (!isObject(input)) return fail();
  const kind = input.kind;
  switch (kind) {
    case "agent":
    case "pi":
      return wireEvent(agentEvent(input.event));
    case "history":
      return { kind, ...history(input) };
    case "interaction":
      return { kind, request: dialogRequest(input.request) };
    case "interaction_resolved":
      return { kind, id: str(input.id), resolution: resolution(input.resolution) };
    case "interaction_cancelled":
      return { kind, id: str(input.id) };
    case "presentation":
      return { kind, request: presentationRequest(input.request) };
    case "extension_error":
      return { kind, error: extensionError(input.error) };
    case "commands":
      return { kind, commands: commands(input.commands) };
    case "command_output":
      return { kind, text: str(input.text) };
    default:
      return fail();
  }
}
