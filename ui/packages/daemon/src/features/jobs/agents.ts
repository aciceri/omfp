/**
 * The jobs agents start (AGT-320..AGT-327): a job an agent's `job_start` call started shows on that tool run of its
 * thread as a background job (PRT-351): `tool_execution_update` events pushed to the thread's topic, at most every
 * {@link UPDATE_MS} while output comes and once more when it ends, carrying `details.async { state, jobId }`,
 * `exitCode` and the newest output. When it ends, the thread's host hears it (`thread.background_ended`) while it runs,
 * so it can wake its agent (AGT-324); until the thread's transcript shows the end (the wake-up message or a
 * `job_wait` result) or its host stopped, the end is unread: on its way to the agent.
 */

import { type AgentEvent, activity, isObject, wireEvent } from "@omfp/core";
import type { JobOutput } from "@omfp/protocol";
import type { KernelContext } from "../../kernel/context.ts";
import { type BackgroundEnded, JOB_MESSAGE, JOB_WAIT_TOOL, RESULT_CHARS } from "./contract.ts";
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
    ...(job.name === undefined ? {} : { name: job.name }),
    state: backgroundState(job),
    exitCode: status.state === "exited" ? (status.code ?? null) : null,
    signal: status.state === "exited" ? (status.signal ?? null) : null,
    output,
    omittedLines: Math.max(0, topic.lineCount - shown),
  };
}

/** The jobs agents started whose end their agent has not read yet. */
export interface UnreadEnds {
  /** How many ended jobs of `threadId`'s agent have their end on its way to it. */
  unread(threadId: string): number;
}

/**
 * Follows the jobs agents start: their tool runs' updates and their ends, each end told once `noticed` (the job's
 * last notified lines going, when they are still being matched) settles.
 */
export function followAgentJobs(
  k: KernelContext,
  engine: JobEngine,
  noticed: (job: Job) => Promise<void> | undefined,
): UnreadEnds {
  const pending = new Map<string, Timer>();
  /** The ends told to each thread's host and not in its transcript yet, by thread id. */
  const unread = new Map<string, Set<string>>();
  const read = (threadId: string, jobIds: readonly string[]) => {
    const ids = unread.get(threadId);
    if (ids === undefined) return;
    for (const id of jobIds) ids.delete(id);
    if (ids.size === 0) unread.delete(threadId);
  };
  const update = (job: Job) => {
    if (job.startedBy === undefined || job.toolCallId === undefined) return;
    const thread = k.threads.get(job.startedBy);
    if (thread === undefined) return;
    const view = backgroundJob(job, UPDATE_CHARS);
    const event: AgentEvent = {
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
    thread.push(wireEvent(event));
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
    const thread = job.startedBy === undefined ? undefined : k.threads.get(job.startedBy);
    // A thread whose host does not run is not started for it: its agent reads the job when it asks.
    const told = thread !== undefined && thread.hostState === "running" && thread.offers("ended");
    // Unread before its tool run's update: whoever that update wakes sees the end on its way.
    if (told) unread.set(thread.id, (unread.get(thread.id) ?? new Set()).add(job.id));
    update(job);
    if (!told) return;
    const ended: BackgroundEnded = backgroundJob(job, RESULT_CHARS);
    const tell = () => {
      // Its host stopped or another one runs since (a stop drops the unread ends): the agent reads it when it asks.
      if (thread.hostState !== "running" || unread.get(thread.id)?.has(job.id) !== true) return;
      thread.agent.ended(ended).catch((error: unknown) => {
        k.log(`thread ${thread.id}: cannot tell its agent job ${job.id} ended: ${String(error)}`);
        read(thread.id, [job.id]);
      });
    };
    const lastNotice = noticed(job);
    if (lastNotice === undefined) tell();
    else void lastNotice.then(tell);
  });
  k.threads.onEvent((thread, event) => {
    if (!unread.has(thread.id)) return;
    if (event.kind === "process" && event.state.state !== "running") unread.delete(thread.id);
    const step = activity(event);
    if (!step) return;
    if (step.type === "message_end" && step.message.role === "custom" && step.message.customType === JOB_MESSAGE) {
      read(thread.id, endedIds(step.message.details));
    } else if (
      step.type === "tool_execution_end" &&
      (step.toolName === JOB_WAIT_TOOL || step.toolName === JOB_START_TOOL) &&
      isObject(step.result)
    ) {
      // `job_start` carries the end of a job that never got ready (AGT-461).
      read(thread.id, endedIds(step.result.details));
    }
  });
  k.onStop(() => {
    for (const timer of pending.values()) clearTimeout(timer);
    pending.clear();
  });
  return { unread: (threadId) => unread.get(threadId)?.size ?? 0 };
}

/** The ids of the jobs whose ends `details` carries: one end, or `{ jobs }` (the wake-up message, `job_wait`). */
function endedIds(details: unknown): string[] {
  if (!isObject(details)) return [];
  const ends = Array.isArray(details.jobs) ? details.jobs : [details];
  return ends.flatMap((end) => (isObject(end) && typeof end.jobId === "string" ? [end.jobId] : []));
}
