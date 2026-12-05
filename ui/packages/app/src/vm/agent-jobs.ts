/**
 * The background commands of the left column (UI-1070, UI-1071): the jobs each thread's agent started (`job_start`,
 * AGT-320) as its summary lists them (`agentJobs`, PRT-354), one transient row each under the thread. A running job
 * shows how long it has run; a finished one its outcome for {@link FINISHED_SHOWN_MS} after this window saw it end,
 * then goes; a failed one stays until its thread is selected. Times are on the window's monotonic clock from when it
 * first saw the job (UI-681); a job that had ended before the window first saw its thread is history, never shown.
 */

import type { AgentJob, ThreadSummary } from "@omfp/protocol";

/** How long a finished job's row shows its outcome. */
export const FINISHED_SHOWN_MS = 10_000;

/** A job of the column, as its row shows it. */
export interface AgentJobRow {
  readonly threadId: string;
  readonly jobId: string;
  /** The label its agent gave it (`job_start`'s `name`), which the row shows before its command (UI-1076). */
  readonly name: string | undefined;
  readonly command: string;
  readonly state: AgentJob["state"];
  readonly exitCode: number | null;
  readonly progress?: AgentJob["progress"];
  /** When this window first saw it. */
  readonly start: number;
  /** When this window saw it end; `undefined` while it runs. */
  readonly end: number | undefined;
  /** It failed while its thread was not selected, which it has not been since: the row stays. */
  readonly pinned: boolean;
}

/** What the window saw of the agents' jobs. */
export interface SeenAgentJobs {
  /** The threads it looked at: a job that ended before then is history. */
  readonly threads: ReadonlySet<string>;
  /** The rows, by job id, in the order the window saw the jobs start. */
  readonly rows: ReadonlyMap<string, AgentJobRow>;
  /** The jobs still listed that show no row (history, or their outcome shown long enough). */
  readonly done: ReadonlySet<string>;
}

export const NO_AGENT_JOBS: SeenAgentJobs = { threads: new Set(), rows: new Map(), done: new Set() };

/** `row` once the window saw `job` end at `now`; a failure pins it unless its thread is the selected one. */
function ended(row: AgentJobRow, job: AgentJob, selected: string | undefined, now: number): AgentJobRow {
  return {
    ...row,
    state: job.state,
    exitCode: job.exitCode,
    progress: undefined,
    end: now,
    pinned: job.state === "failed" && row.threadId !== selected,
  };
}

/**
 * `seen` after looking at `threads` at `now` with `selected` the selected thread: new running jobs get a row, rows of
 * jobs that ended get their outcome, rows past their time go, as do those whose thread or running job left the index
 * (deleted, or the daemon restarted: no outcome to show); a job first seen ended gets a row only on a thread the window
 * looked at before (it started and ended between two looks). The same object when nothing changed.
 */
export function observeAgentJobs(
  seen: SeenAgentJobs,
  threads: readonly ThreadSummary[],
  selected: string | undefined,
  now: number,
): SeenAgentJobs {
  const listed = new Map<string, { threadId: string; job: AgentJob }>();
  for (const thread of threads) {
    for (const job of thread.agentJobs ?? []) {
      listed.set(job.jobId, { threadId: thread.id, job });
    }
  }
  const ids = new Set(threads.map((thread) => thread.id));
  let changed = ids.size !== seen.threads.size || [...ids].some((id) => !seen.threads.has(id));
  const rows = new Map<string, AgentJobRow>();
  const done = new Set<string>();
  for (const [jobId, row] of seen.rows) {
    const entry = listed.get(jobId);
    const current = entry?.threadId === row.threadId ? entry.job : undefined;
    let next = row;
    if (current !== undefined && row.end === undefined) {
      if (current.state !== "running") {
        next = ended(row, current, selected, now);
      } else if (current.progress !== row.progress) {
        next = { ...row, progress: current.progress };
      }
    }
    if (next.pinned && next.threadId === selected) {
      next = { ...next, pinned: false };
    }
    // Its thread or its running job left the index (deleted, the daemon restarted): no outcome to show.
    const gone = !ids.has(next.threadId) || (current === undefined && next.end === undefined);
    const over = next.end !== undefined && !next.pinned && now - next.end >= FINISHED_SHOWN_MS;
    if (gone || over) {
      changed = true;
      if (current !== undefined) {
        done.add(jobId);
      }
      continue;
    }
    changed ||= next !== row;
    rows.set(jobId, next);
  }
  for (const [jobId, { threadId, job }] of listed) {
    if (rows.has(jobId) || done.has(jobId)) {
      continue;
    }
    if (seen.done.has(jobId) || (job.state !== "running" && !seen.threads.has(threadId))) {
      done.add(jobId);
      changed ||= !seen.done.has(jobId);
      continue;
    }
    const row: AgentJobRow = {
      threadId,
      jobId,
      name: job.name ?? undefined,
      command: job.command,
      state: "running",
      exitCode: null,
      progress: job.progress,
      start: now,
      end: undefined,
      pinned: false,
    };
    rows.set(jobId, job.state === "running" ? row : ended(row, job, selected, now));
    changed = true;
  }
  changed ||= done.size !== seen.done.size;
  return changed ? { threads: ids, rows, done } : seen;
}

/** The rows of `seen` by thread, in the order the window saw them start. */
export function agentJobRows(seen: SeenAgentJobs): ReadonlyMap<string, readonly AgentJobRow[]> {
  const byThread = new Map<string, AgentJobRow[]>();
  for (const row of seen.rows.values()) {
    const rows = byThread.get(row.threadId);
    if (rows === undefined) {
      byThread.set(row.threadId, [row]);
    } else {
      rows.push(row);
    }
  }
  return byThread;
}

/** How long the job of `row` ran, until `now` while it runs; never below zero (UI-680). */
export function agentJobElapsed(row: AgentJobRow, now: number): number {
  return Math.max(0, (row.end ?? now) - row.start);
}

/** When the next finished row of `seen` goes, on the clock of its times; `undefined` when none will by time alone. */
export function nextAgentJobExpiry(seen: SeenAgentJobs): number | undefined {
  let next: number | undefined;
  for (const row of seen.rows.values()) {
    if (row.end !== undefined && !row.pinned) {
      next = Math.min(next ?? Number.POSITIVE_INFINITY, row.end + FINISHED_SHOWN_MS);
    }
  }
  return next;
}
