/**
 * What the kernel's jobs and a thread host's background tools (`pi/features/background.ts`) say to each other
 * (AGT-320..AGT-325, AGT-460..AGT-463): the agent starts jobs with `jobs.start` (its thread is their owner; its `name`
 * and `notify` too), waits for readiness with {@link AGENT_JOB_READY}, reports progress with {@link AGENT_JOB_PROGRESS}
 * (AGT-326), reads them with `jobs.output` (PRT-353),
 * and its host hears each one end through `thread.background_ended` and each notified line through
 * `thread.background_notice`.
 */

import type { JobOutput } from "@omfp/protocol";

/** Kernel → thread host: a job the thread's agent started ended (`BackgroundEnded` → `null`). */
export const BACKGROUND_ENDED = "thread.background_ended";

/** Thread host → kernel (`kernel.call`, as the thread's agent): `{}` → {@link AgentJobIds}, the running jobs the
 * thread's agent started, known to the kernel across host restarts. */
export const AGENT_JOBS = "jobs.agent_running";

/** Result of {@link AGENT_JOBS}. */
export interface AgentJobIds {
  jobIds: string[];
}

/** Payload of {@link BACKGROUND_ENDED}: the ended job, its output cut to {@link RESULT_CHARS}. */
export type BackgroundEnded = JobOutput;

/** Kernel → thread host: lines of a job the thread's agent started matched its `notify` (`BackgroundNotice` → `null`). */
export const BACKGROUND_NOTICE = "thread.background_notice";

/** Payload of {@link BACKGROUND_NOTICE}. */
export interface BackgroundNotice {
  jobId: string;
  name?: string;
  command: string;
  /** The matching lines since the last notice, each cut to {@link NOTICE_LINE_CHARS}. */
  lines: string[];
  /** Too many lines matched, or matching took too long: this is the job's last notice. */
  stopped: boolean;
  /** Matching one line took longer than this many ms (`agents.jobs.patternTimeoutMs`): why the notices stopped. */
  slowMs?: number;
}

/** Characters of a notified line kept. */
export const NOTICE_LINE_CHARS = 500;
/**
 * Without the workspace's `agents.jobs`: more than this many lines matching `notify` within this many seconds stop the
 * job's notices (`notifyMaxLines`, `notifyWindowSeconds`), `ready` waits this many seconds (`readyTimeoutSeconds`), and
 * a `notify` or `ready.log` pattern taking longer than this many ms on one line is given up (`patternTimeoutMs`).
 */
export const DEFAULT_NOTIFY_MAX_LINES = 10;
export const DEFAULT_NOTIFY_WINDOW_SECONDS = 5;
export const DEFAULT_READY_TIMEOUT_SECONDS = 30;
export const DEFAULT_PATTERN_TIMEOUT_MS = 250;

/**
 * Thread host → kernel (`kernel.call`, as the thread's agent): `JobReadyParams` → {@link JobReady}, once the job is
 * ready (a line matching `log`, or `port` accepting a TCP connection), ended, or `timeoutMs` passed.
 */
export const AGENT_JOB_READY = "jobs.agent_ready";

/** Params of {@link AGENT_JOB_READY}. */
export interface JobReadyParams {
  /** The job's id or name. */
  jobId: string;
  log?: string;
  port?: number;
  /** Where `port` is probed; `127.0.0.1` and `::1` without. */
  host?: string;
  /** Default: the workspace's `agents.jobs.readyTimeoutSeconds` (30 s). */
  timeoutMs?: number;
}

/**
 * Result of {@link AGENT_JOB_READY}: ready (the matching line, or the port), else why not (`slow`: `log` took longer
 * than `slowMs` on one line and was given up, without a `port` to wait for), how long it waited and the job as it is.
 */
export type JobReady =
  | { ready: true; line?: string; port?: number }
  | { ready: false; reason: "timeout" | "ended"; waitedMs: number; job: JobOutput }
  | { ready: false; reason: "slow"; slowMs: number; waitedMs: number; job: JobOutput };

/** Thread host → kernel: replace or clear an owned running job's progress; answer its canonical job id. */
export const AGENT_JOB_PROGRESS = "jobs.agent_progress";

/** The custom message type of the ends of jobs that wake the agent (AGT-324). */
export const JOB_MESSAGE = "omfp_job";
/** The tool that waits for jobs to end, its result carrying their ends (`details.jobs`). */
export const JOB_WAIT_TOOL = "job_wait";
/** The tool that reports progress on a job. */
export const JOB_PROGRESS_TOOL = "job_progress";

/** Maximum number of Unicode code points in a progress note. */
export const PROGRESS_NOTE_CHARS = 500;

/** Default size of `jobs.output`. */
export const OUTPUT_CHARS = 16_000;
/** Size of the output an end (wake-up message, `job_wait`) carries. */
export const RESULT_CHARS = 4_000;
