/**
 * What the live voice's user-host methods and its `live` signal carry (`live.connect`, `live.state`, …): shared by
 * the plugin (`index.ts`) and the window module (`window/`).
 */

import type { LiveVoice } from "./window/names.ts";

export type { LiveVoice };

/** Maximum scheduled audio ahead of the browser clock; the host allows for it before requiring playback ack. */
export const CLAUDE_PLAYBACK_AHEAD_MS = 90_000;

/** Who opened a call: the window's `system.hello` client name and connection number (its `caller.window`). */
export interface LiveOwner {
  client: string;
  window: number;
}

/** The voice's phase: `working` while a delegation runs; `speaking` only as the window hears the voice itself. */
export type LivePhase = "connecting" | "listening" | "working" | "speaking" | "muted" | "error";

/** Work requested through a Claude call, independent of its audio phase (UI-1308). */
export type LiveActivity = "search" | "delegation";

export type LiveRole = "user" | "assistant";

/** The text of one realtime turn of one speaker. */
export interface LiveLine {
  role: LiveRole;
  turn: number;
  text: string;
  /** The turn ended; later text of the turn is ignored. */
  final: boolean;
}

/** A thread's running call. */
export interface LiveSession {
  owner: LiveOwner;
  /** Unlike the realtime relay, this backend does not keep its own copy of conversation context. */
  backend?: "claude";
  /** The voice's phase; `null` until it reports one. */
  phase: LivePhase | null;
  /** Claude Dictate is open for samples, independently of the thread's work phase. */
  dictationReady?: boolean;
  /** Session-local, nonnegative integer increasing when a Claude voice action actually begins. Absent means zero. */
  voiceAction?: number;
  /** Active Claude lookup or voice-bound thread work; not part of saved call memory. */
  activity?: LiveActivity;
  /** One line per role and turn, in order of first appearance. */
  transcript: LiveLine[];
  /**
   * The thread's transcript length when the call started: the voice's context holds the messages before it
   * (DMN-105), so a prompt typed from there on is unknown to it.
   */
  context_end: number;
}

/** A thread's live voice, as `live.state` answers it and the `live` signal sends it on every change. */
export interface LiveThread {
  /** The running call; `null` when none runs. */
  session: LiveSession | null;
  /** Readable message of the failure the last call ended on (DMN-104); `null` when it ended well or none ran. */
  error: string | null;
}

/** `live.connect` params. */
export interface LiveConnectParams {
  threadId: string;
  /** SDP offer of the window's WebRTC peer: one sendrecv Opus audio track plus an `oai-events` data channel. */
  sdpOffer: string;
}

/** `live.connect` result. */
export interface LiveConnected {
  /** SDP answer to apply to the peer right away. */
  sdpAnswer: string;
  /** The realtime voice of the call. */
  voice: string;
  /**
   * omfp's live prompt and `<about>` section as the voice reads them, in appends of at most 500 bytes, which the
   * window sends to the session as silent context once the peer's data channel opens (DMN-118): the realtime endpoint
   * ignores the instructions passed at the start.
   */
  context: string[];
}
