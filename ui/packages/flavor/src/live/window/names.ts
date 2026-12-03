/** Names the live voice's plugin and its window module share (the plugin imports them from here). */

/** The signal (`ctx.threads.signal`) carrying a thread's `LiveThread`. */
export const LIVE_SIGNAL = "live";

/**
 * The realtime voices of Codex live calls (omp 19.4.0's `packages/coding-agent/src/live/voices.ts`); `sol` is the
 * default.
 */
export const LIVE_VOICES = [
  "arbor",
  "aube",
  "breeze",
  "bubbie",
  "cove",
  "ember",
  "haetsal",
  "hanul",
  "himari",
  "juniper",
  "leher",
  "maple",
  "marin",
  "miko",
  "neer",
  "porto",
  "rindo",
  "rio",
  "rivage",
  "selva",
  "sol",
  "sonna",
  "spruce",
  "tinta",
  "vale",
  "viola",
] as const;

export type LiveVoice = (typeof LIVE_VOICES)[number];

/**
 * How a call's voice works (the `live` part's `mode` option, `:live-mode`): `relay` (the default) — the voice answers
 * the user itself and delegates their requests to the thread's agent; `direct` — it only transcribes the user, whose
 * words go to the agent as their own messages, and says the agent's answers word for word.
 */
export const LIVE_MODES = ["relay", "direct"] as const;

export type LiveMode = (typeof LIVE_MODES)[number];
