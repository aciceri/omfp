/**
 * The realtime ("Frameless Bidi") messages of a live voice call, as omp 19.4.0 speaks them with Codex
 * (`packages/coding-agent/src/live/protocol.ts`): the session posted with the SDP offer, the client messages sent on
 * the call's sideband WebSocket, and the server events read from it. Direct calls (`mode: "direct"`) add what omp's
 * messages do not carry, in OpenAI Realtime's terms: the turn detection without automatic answers and
 * `response.create`; the session events `turn.created` (assistant), `response.created` and `response.done` say when
 * the voice speaks.
 */

import { isObject } from "@omfp/core";
import type { LiveMode } from "./window/names.ts";

/** The realtime model of Codex live calls. */
export const LIVE_MODEL = "gpt-live-1.1-codex";

/** How many UTF-8 bytes one context append carries at most (the endpoint refuses longer ones). */
export const CONTEXT_CHUNK_BYTES = 500;

export type LiveContextChannel = "speakable" | "commentary";

/**
 * The realtime API's turn detection (OpenAI Realtime `audio.input.turn_detection`): with `create_response: false` a
 * user's turn ends without the voice answering; only a `response.create` makes it speak. omp's Frameless Bidi messages
 * carry none (relay calls send none at the start, as omp does); direct calls send it at the start, switches both ways.
 */
export interface LiveTurnDetection {
  type: "server_vad";
  create_response: boolean;
}

/** A call's audio: the voice, and the turn detection when one is set. */
export interface LiveAudio {
  input?: { turn_detection: LiveTurnDetection };
  output: { voice: string };
}

/** What the client sends on the sideband. */
export type LiveClientMessage =
  | {
      type: "session.update";
      session: { type: "realtime"; instructions: string; audio: LiveAudio; delegation: { type: "client" } };
    }
  | {
      type: "delegation.context.append";
      delegation_item_id: string;
      channel?: LiveContextChannel;
      content: { type: "input_text"; text: string }[];
    }
  | { type: "session.context.append"; channel: "commentary"; content: { type: "input_text"; text: string }[] }
  /** Makes the voice speak once, as `instructions` say (the OpenAI Realtime client event). */
  | { type: "response.create"; response: { instructions: string } }
  | { type: "session.close" };

/** What the server sends, as far as the daemon reads it. */
export type LiveServerEvent =
  | { type: "session.started" }
  | { type: "input_transcript.added" | "output_transcript.added"; text: string }
  | { type: "turn.done"; role: "user" | "assistant"; transcript: string }
  /** The voice started speaking (Frameless Bidi's assistant `turn.created`, OpenAI Realtime's `response.created`). */
  | { type: "speech.started" }
  /** The voice is done speaking (OpenAI Realtime's `response.done`; an assistant `turn.done` says it too). */
  | { type: "speech.done" }
  | { type: "delegation.created"; id: string; request: string }
  | { type: "error"; message: string }
  | { type: "other" };

/** Parses one sideband message; `undefined` for one that is not a typed JSON object. */
export function parseLiveServerEvent(payload: string): LiveServerEvent | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return undefined;
  }
  if (!isObject(parsed) || typeof parsed.type !== "string") return undefined;
  switch (parsed.type) {
    case "session.started":
      return { type: "session.started" };
    case "input_transcript.added":
    case "output_transcript.added": {
      const item = parsed.item;
      return isObject(item) && typeof item.text === "string" ? { type: parsed.type, text: item.text } : undefined;
    }
    case "turn.created": {
      const turn = parsed.turn;
      return isObject(turn) && turn.role === "assistant" ? { type: "speech.started" } : { type: "other" };
    }
    case "response.created":
      return { type: "speech.started" };
    case "response.done":
      return { type: "speech.done" };
    case "turn.done": {
      const turn = parsed.turn;
      if (!isObject(turn) || typeof turn.transcript !== "string") return undefined;
      if (turn.role !== "user" && turn.role !== "assistant") return undefined;
      return { type: "turn.done", role: turn.role, transcript: turn.transcript };
    }
    case "delegation.created": {
      const item = parsed.item;
      if (!isObject(item) || item.type !== "delegation" || item.target !== "client" || typeof item.id !== "string") {
        return undefined;
      }
      const texts = Array.isArray(item.content)
        ? item.content.flatMap((part) =>
            isObject(part) && part.type === "input_text" && typeof part.text === "string" ? [part.text] : [],
          )
        : [];
      return { type: "delegation.created", id: item.id, request: texts.join("\n").trim() };
    }
    case "error": {
      if (typeof parsed.message === "string") return { type: "error", message: parsed.message };
      const error = parsed.error;
      if (isObject(error) && typeof error.message === "string") return { type: "error", message: error.message };
      return { type: "error", message: JSON.stringify(error ?? parsed) };
    }
    default:
      return { type: "other" };
  }
}

/**
 * The audio of a `mode` call: a direct call's turn detection never answers on its own; a relay call's is left out
 * unless `switched` (a call switching back to relay answers on its own again).
 */
function liveAudio(voice: string, mode: LiveMode, switched: boolean): LiveAudio {
  if (mode === "relay" && !switched) return { output: { voice } };
  return {
    input: { turn_detection: { type: "server_vad", create_response: mode === "relay" } },
    output: { voice },
  };
}

/** The session posted with the SDP offer to Codex. */
export function liveSessionPayload(instructions: string, voice: string, mode: LiveMode) {
  return { model: LIVE_MODEL, instructions, audio: liveAudio(voice, mode, false), delegation: { type: "client" } };
}

/**
 * The `session.update` a custom endpoint gets once its sideband opens (its signaling got only the SDP), and every call
 * when it switches `mode` (`switched`).
 */
export function liveSessionUpdate(
  instructions: string,
  voice: string,
  mode: LiveMode,
  switched = false,
): LiveClientMessage {
  return {
    type: "session.update",
    session: {
      type: "realtime",
      instructions,
      audio: liveAudio(voice, mode, switched),
      delegation: { type: "client" },
    },
  };
}

/** Silent context appended to the session (the window's appends at the start, the plugin's on a switch). */
export function sessionContextAppend(text: string): LiveClientMessage {
  return { type: "session.context.append", channel: "commentary", content: [{ type: "input_text", text }] };
}

/** Makes the voice say `text` exactly, and nothing else (direct calls). */
export function speakVerbatim(text: string): LiveClientMessage {
  const instructions =
    "Say exactly the following text aloud, word for word, in its language, and nothing else: no greeting, no " +
    `comment, no question.\n\n${text}`;
  return { type: "response.create", response: { instructions } };
}

/** Context appended to the delegation `id`: the agent's progress (`commentary`) or its final answer. */
export function delegationAppend(id: string, text: string, channel?: LiveContextChannel): LiveClientMessage {
  return {
    type: "delegation.context.append",
    delegation_item_id: id,
    ...(channel === undefined ? {} : { channel }),
    content: [{ type: "input_text", text }],
  };
}

/**
 * `text` in pieces of at most {@link CONTEXT_CHUNK_BYTES} UTF-8 bytes, cut at line ends where a line fits and at
 * character boundaries where it does not.
 */
export function chunkContext(text: string): string[] {
  const encoder = new TextEncoder();
  const chunks: string[] = [];
  let chunk = "";
  let bytes = 0;
  for (const line of text.split(/(?<=\n)/)) {
    const lineBytes = encoder.encode(line).length;
    if (bytes + lineBytes > CONTEXT_CHUNK_BYTES && chunk !== "") {
      chunks.push(chunk);
      chunk = "";
      bytes = 0;
    }
    for (const character of line) {
      const size = encoder.encode(character).length;
      if (bytes + size > CONTEXT_CHUNK_BYTES) {
        chunks.push(chunk);
        chunk = "";
        bytes = 0;
      }
      chunk += character;
      bytes += size;
    }
  }
  if (chunk !== "") chunks.push(chunk);
  return chunks;
}
