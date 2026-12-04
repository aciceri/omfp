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
