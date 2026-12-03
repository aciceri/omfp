/**
 * What the kernel's jobs and a thread host's background tools (`pi/features/background.ts`) say to each other
 * (AGT-320..AGT-325): the agent starts jobs with `jobs.start` (its thread is their owner), reads them with
 * `jobs.output` (PRT-353), and its host hears each one end through `thread.background_ended`.
 */

import type { JobOutput } from "@omfp/protocol";

/** Kernel → thread host: a job the thread's agent started ended (`BackgroundEnded` → `null`). */
export const BACKGROUND_ENDED = "thread.background_ended";

/** Payload of {@link BACKGROUND_ENDED}: the ended job, its output cut to {@link RESULT_CHARS}. */
export type BackgroundEnded = JobOutput;

/** Default size of `jobs.output`. */
export const OUTPUT_CHARS = 16_000;
/** Size of the output an end (wake-up message, `job_wait`) carries. */
export const RESULT_CHARS = 4_000;
