/**
 * Rebuilding a streaming assistant message from pi's `message_update` events (`AssistantMessageEvent`, `wire.ts`):
 * `*_start` opens the block at `contentIndex` (its shell from `block`, else from pi's `partial`) with its streamed
 * content emptied, deltas append to it, and `*_end` is authoritative for it. Every function returns a new message and
 * leaves its inputs untouched.
 */

import { isObject } from "./json.ts";
import type { StreamingMessage } from "./state.ts";
import {
  type AssistantContent,
  type AssistantMessage,
  type AssistantMessageEvent,
  type AssistantMessageEventType,
  assistantContent,
  assistantContentList,
} from "./wire.ts";

/** The block kinds that stream a string, by their `type`. */
type Streamed = "text" | "thinking" | "toolCall";

/** Key of the streamed string of each kind; a tool call's holds its partial argument JSON. */
const STREAMED_KEY: { [K in Streamed]: string } = { text: "text", thinking: "thinking", toolCall: "partialArgs" };

/** An empty assistant message with id `messageId`. */
export function newStreamingMessage(messageId: string | null): StreamingMessage {
  return { message_id: messageId, message: { role: "assistant", content: [] } };
}

/** `block` with its streamed string set by `update` (from the current string, `""` when missing or not a string). */
function withStreamed(block: AssistantContent, kind: Streamed, update: (current: string) => string): AssistantContent {
  if (block.type !== kind) {
    return block;
  }
  const key = STREAMED_KEY[kind];
  const current = block[key];
  return { ...block, [key]: update(typeof current === "string" ? current : "") };
}

/** A `contentIndex` usable as an array index. */
function slot(index: unknown): number | undefined {
  return typeof index === "number" && Number.isSafeInteger(index) && index >= 0 ? index : undefined;
}

/** Sets the block at `index`, appending when the index is past the end. Undecodable content starts over. */
function put(message: AssistantMessage, index: number, block: AssistantContent): AssistantMessage {
  const content = [...(assistantContentList(message.content) ?? [])];
  if (index < content.length) {
    content[index] = block;
  } else {
    content.push(block);
  }
  return { ...message, content };
}

/** The block an event puts at `index` of `message`; `undefined` when it changes nothing. */
type Step = (message: AssistantMessage, event: AssistantMessageEvent, index: number) => AssistantContent | undefined;

/** The block a `*_start` opened: the daemon's `block`, else pi's `partial.content[index]`. */
function opened(event: AssistantMessageEvent, index: number): AssistantContent | undefined {
  const partial = isObject(event.partial) ? event.partial.content : undefined;
  return assistantContent(event.block) ?? (Array.isArray(partial) ? assistantContent(partial[index]) : undefined);
}

/** `*_start`: the opened block (or an empty block of `kind`) with its streamed string emptied. */
function begin(kind: Streamed): Step {
  return (_message, event, index) => withStreamed(opened(event, index) ?? { type: kind }, kind, () => "");
}

/** `*_delta`: appends to the block at `index` when it is of `kind`. */
function append(kind: Streamed): Step {
  return (message, event, index) => {
    const delta = event.delta;
    const block = assistantContentList(message.content)?.[index];
    return typeof delta === "string" && block?.type === kind
      ? withStreamed(block, kind, (current) => current + delta)
      : undefined;
  };
}

/** `text_end` / `thinking_end`: the rebuilt block with `content` as its text. */
function finish(kind: Streamed): Step {
  return (message, event, index) => {
    const content = typeof event.content === "string" ? event.content : undefined;
    const block = assistantContentList(message.content)?.[index] ?? { type: kind };
    return withStreamed(block, kind, (current) => content ?? current);
  };
}

/** `toolcall_end`: the complete call. */
const called: Step = (_message, event) =>
  isObject(event.toolCall) ? { ...event.toolCall, type: "toolCall" } : undefined;

/** The step of every event that rebuilds a block; `start`, `done` and `error` carry nothing to rebuild
 * (`message_start` and `message_end` carry the same message). */
const STEPS: { [T in AssistantMessageEventType]?: Step } = {
  text_start: begin("text"),
  thinking_start: begin("thinking"),
  toolcall_start: begin("toolCall"),
  text_delta: append("text"),
  thinking_delta: append("thinking"),
  toolcall_delta: append("toolCall"),
  text_end: finish("text"),
  thinking_end: finish("thinking"),
  toolcall_end: called,
};

function rebuild(message: AssistantMessage, event: AssistantMessageEvent): AssistantMessage {
  const step = STEPS[event.type];
  const index = slot(event.contentIndex);
  if (step === undefined || index === undefined) {
    return message;
  }
  const block = step(message, event, index);
  return block === undefined ? message : put(message, index, block);
}

/** Applies one `message_update`. */
export function applyStreamEvent(streaming: StreamingMessage, event: AssistantMessageEvent): StreamingMessage {
  const next = rebuild(streaming.message, event);
  return next === streaming.message ? streaming : { ...streaming, message: next };
}
