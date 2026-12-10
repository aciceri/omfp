/** The validated payload of the user host's voice transcript writer (DMN-1669). */

import type { VoiceLogTurn } from "./contracts.ts";
import { RpcFailure } from "./rpc.ts";

/** pi's custom message type, also recognized by the chat renderer (UI-199). */
export const VOICE_LOG_CUSTOM_TYPE = "omfp-voice";

/** Space for the full spoken transcript, independently of how much the model reads. */
const MAX_TURNS = 10_000;
const MAX_CHARS = 4 * 1024 * 1024;

/** Check and copy the voice turns, keeping only the speaker and text. */
export function voiceLogTurns(raw: unknown): VoiceLogTurn[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_TURNS) {
    throw new RpcFailure("bad_request", `voice log needs 1 to ${MAX_TURNS} turns`);
  }
  let chars = 0;
  const turns: VoiceLogTurn[] = [];
  for (const turn of raw) {
    const { role, text } = (turn !== null && typeof turn === "object" ? turn : {}) as Partial<VoiceLogTurn>;
    if ((role !== "user" && role !== "assistant") || typeof text !== "string" || text.trim() === "") {
      throw new RpcFailure("bad_request", "each voice log turn needs a user or assistant role and nonblank text");
    }
    chars += text.length;
    if (chars > MAX_CHARS) throw new RpcFailure("bad_request", `voice log exceeds ${MAX_CHARS} UTF-16 code units`);
    turns.push({ role, text });
  }
  return turns;
}
