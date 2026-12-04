/**
 * The realtime ("Frameless Bidi") messages of a live voice call, as omp 19.4.0 speaks them with Codex
 * (`packages/coding-agent/src/live/protocol.ts`): the session posted with the SDP offer, the client messages sent on
 * the call's sideband WebSocket, and the server events read from it.
 */

import { isObject } from "@omfp/core";

/** The realtime model of Codex live calls. */
export const LIVE_MODEL = "gpt-live-1.1-codex";

/** How many UTF-8 bytes one context append carries at most (the endpoint refuses longer ones). */
export const CONTEXT_CHUNK_BYTES = 500;

export type LiveContextChannel = "speakable" | "commentary";

/** What the client sends on the sideband. */
export type LiveClientMessage =
  | {
      type: "session.update";
      session: {
        type: "realtime";
        instructions: string;
        audio: { output: { voice: string } };
        delegation: { type: "client" };
      };
    }
  | {
      type: "delegation.context.append";
      delegation_item_id: string;
      channel?: LiveContextChannel;
      content: { type: "input_text"; text: string }[];
    }
  | { type: "session.close" };

/** What the server sends, as far as the daemon reads it. */
export type LiveServerEvent =
  | { type: "session.started" }
  | { type: "input_transcript.added" | "output_transcript.added"; text: string }
  | { type: "turn.done"; role: "user" | "assistant"; transcript: string }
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

/** The session posted with the SDP offer to Codex. */
export function liveSessionPayload(instructions: string, voice: string) {
  return { model: LIVE_MODEL, instructions, audio: { output: { voice } }, delegation: { type: "client" } };
}

/** The `session.update` a custom endpoint gets once its sideband opens (its signaling got only the SDP). */
export function liveSessionUpdate(instructions: string, voice: string): LiveClientMessage {
  return {
    type: "session.update",
    session: { type: "realtime", instructions, audio: { output: { voice } }, delegation: { type: "client" } },
  };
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
