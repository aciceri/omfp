/** Compact progress labels for running background jobs (UI-1258). */

import type { AgentJob } from "@omfp/protocol";

type JobProgress = NonNullable<AgentJob["progress"]>;

/** Match against the owning thread's summaries, not the transcript or the job's output. */
export function runningJobProgress(jobs: readonly AgentJob[] | undefined, jobId: string): JobProgress | undefined {
  return jobs?.find((job) => job.jobId === jobId && job.state === "running")?.progress;
}

function eta(ms: number): string {
  const seconds = Math.max(0, Math.ceil(ms / 1000));
  const minutes = Math.ceil(seconds / 60);
  const hours = Math.ceil(minutes / 60);
  if (seconds < 60) {
    return `~${seconds}s`;
  }
  if (minutes < 60) {
    return `~${minutes}m`;
  }
  return hours < 24 ? `~${hours}h` : `~${Math.ceil(hours / 24)}d`;
}

/** Notes remain in a tooltip, so even long notes do not take space in the row. */
export function jobProgressLabel(progress: JobProgress | undefined, now: number): string | undefined {
  const parts: string[] = [];
  if (progress?.percent !== undefined) {
    parts.push(`${Math.floor(progress.percent * 10) / 10}%`);
  }
  if (progress?.etaAt !== undefined) {
    parts.push(eta(progress.etaAt - now));
  }
  return parts.length === 0 ? undefined : parts.join(" · ");
}
