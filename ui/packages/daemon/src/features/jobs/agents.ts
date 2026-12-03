/**
 * The jobs agents start (AGT-320..AGT-326): a job an agent's `job_start` call started shows on that tool run of its
 * thread as a background job (PRT-351): `tool_execution_update` events pushed to the thread's topic, at most every
 * {@link UPDATE_MS} while output comes and once more when it ends, carrying `details.async { state, jobId }`,
 * `exitCode` and the newest output. When it ends, the thread's host hears it (`thread.background_ended`) while it runs,
 * so it can wake its agent (AGT-324).
 */

import type { PiEvent } from "@omfp/core";
import type { JobOutput } from "@omfp/protocol";
import type { KernelContext } from "../../kernel/context.ts";
import { BACKGROUND_ENDED, type BackgroundEnded, RESULT_CHARS } from "./contract.ts";
import type { Job, JobEngine } from "./engine.ts";

/** How often a running job's tool run is updated at most. */
export const UPDATE_MS = 250;
/** Output a tool run's update carries. */
const UPDATE_CHARS = 8_000;
/** The tool that starts background jobs (`pi/features/background.ts`). */
export const JOB_START_TOOL = "job_start";

/** The state of a job as tool results report it (PRT-100). */
export function backgroundState(job: Job): JobOutput["state"] {
  const status = job.log.state.job.status;
  if (status.state === "running") return "running";
  if (job.killed) return "cancelled";
  return status.code === 0 ? "completed" : "failed";
}

/** A job as an agent reads it, its output cut to `maxChars`. */
export function backgroundJob(job: Job, maxChars: number): JobOutput {
  const topic = job.log.state;
  const status = topic.job.status;
  const output = topic.text(maxChars);
  const shown = output === "" ? 0 : output.split("\n").length;
  return {
    jobId: job.id,
    command: topic.job.command,
    state: backgroundState(job),
    exitCode: status.state === "exited" ? (status.code ?? null) : null,
    signal: status.state === "exited" ? (status.signal ?? null) : null,
    output,
    omittedLines: Math.max(0, topic.lineCount - shown),
  };
}

/** Follows the jobs agents start: their tool runs' updates and their ends. */
export function followAgentJobs(k: KernelContext, engine: JobEngine): void {
  const pending = new Map<string, Timer>();
  const update = (job: Job) => {
    if (job.startedBy === undefined || job.toolCallId === undefined) return;
    const thread = k.threads.get(job.startedBy);
    if (thread === undefined) return;
    const view = backgroundJob(job, UPDATE_CHARS);
    const event: PiEvent = {
      type: "tool_execution_update",
      toolCallId: job.toolCallId,
      toolName: JOB_START_TOOL,
      partialResult: {
        content: [{ type: "text", text: view.output }],
        details: {
          async: { state: view.state, jobId: job.id },
          ...(view.exitCode === null ? {} : { exitCode: view.exitCode }),
        },
      },
    };
    thread.push({ kind: "pi", event });
  };
  engine.onOutput((job) => {
    if (job.toolCallId === undefined || pending.has(job.id)) return;
    pending.set(
      job.id,
      setTimeout(() => {
        pending.delete(job.id);
        if (!job.finished) update(job);
      }, UPDATE_MS),
    );
  });
  engine.onEnded((job) => {
    clearTimeout(pending.get(job.id));
    pending.delete(job.id);
    update(job);
    if (job.startedBy === undefined) return;
    const thread = k.threads.get(job.startedBy);
    // A thread whose host does not run is not started for it: its agent reads the job when it asks.
    if (thread === undefined || thread.hostState !== "running") return;
    const ended: BackgroundEnded = backgroundJob(job, RESULT_CHARS);
    thread.call(BACKGROUND_ENDED, ended).catch((error: unknown) => {
      k.log(`thread ${thread.id}: cannot tell its agent job ${job.id} ended: ${String(error)}`);
    });
  });
  k.onStop(() => {
    for (const timer of pending.values()) clearTimeout(timer);
    pending.clear();
  });
}
