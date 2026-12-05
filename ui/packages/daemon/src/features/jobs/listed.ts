/**
 * The background jobs of an agent on its thread's summary (PRT-354): the jobs it started that run, then the newest of
 * those that ended while the daemon still holds them, so windows list them under the thread in their left column with
 * their outcome (UI-1070). A start, a progress change (PRT-355), and an end publish the thread's summary.
 */

import type { AgentJob } from "@omfp/protocol";
import type { KernelContext } from "../../kernel/context.ts";
import { backgroundState } from "./agents.ts";
import type { Job, JobEngine } from "./engine.ts";

/** How many ended jobs a summary lists at most: the newest ones. */
export const ENDED_LISTED = 3;

/** A job as a summary lists it. */
function listed(job: Job): AgentJob {
  const { command, status } = job.log.state.job;
  return {
    jobId: job.id,
    command,
    ...(job.name === undefined ? {} : { name: job.name }),
    ...(job.progress === undefined ? {} : { progress: job.progress }),
    state: backgroundState(job),
    exitCode: status.state === "exited" ? (status.code ?? null) : null,
  };
}

/** When a finished job ended; 0 for one still running. */
function endedAt(job: Job): number {
  const { status } = job.log.state.job;
  return status.state === "exited" ? status.endedAt : 0;
}

/** The jobs of `jobs` a summary lists: the running ones and the {@link ENDED_LISTED} newest ended ones, in order. */
export function listedJobs(jobs: readonly Job[]): AgentJob[] {
  const ended = jobs
    .filter((job) => job.finished)
    .sort((a, b) => endedAt(b) - endedAt(a))
    .slice(0, ENDED_LISTED);
  return jobs.filter((job) => !job.finished || ended.includes(job)).map(listed);
}

/** Lists each thread's agent jobs and publishes the summary as they start, report progress, and end. */
export function listAgentJobs(k: KernelContext, engine: JobEngine): void {
  k.threads.extend((thread) => {
    const jobs = listedJobs(engine.ofThread(thread.id));
    return jobs.length === 0 ? {} : { agentJobs: jobs };
  });
  const publish = (job: Job) => {
    if (job.startedBy !== undefined && k.threads.get(job.startedBy) !== undefined) k.threads.publish(job.startedBy);
  };
  engine.onStarted(publish);
  engine.onProgress(publish);
  engine.onEnded(publish);
}
