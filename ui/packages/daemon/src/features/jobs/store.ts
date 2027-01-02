/**
 * The runs of declared jobs in the kernel's store (DMN-330): one row per run with its last lines, at most
 * {@link RUNS_KEPT} finished runs per job, and each job's state (its last handled due time, DMN-325, and the thread
 * of a `reuse` prompt job, DMN-992). Runs still `running` at startup died with the previous daemon: `interrupted`.
 */

import type { Database } from "bun:sqlite";
import type { CreatedBy, JobLine, JobRunStatus, RunInfo, RunTrigger } from "@omfp/protocol";
import type { FeatureStore } from "../../kernel/context.ts";
import type { Migrations } from "../../kernel/store.ts";

/** Finished runs kept per job. */
export const RUNS_KEPT = 50;

const MIGRATIONS = [
  `CREATE TABLE job_runs (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    job TEXT NOT NULL,
    trigger TEXT NOT NULL,
    started_by TEXT,
    thread_id TEXT,
    command TEXT,
    started_at INTEGER NOT NULL,
    ended_at INTEGER,
    status TEXT NOT NULL,
    reason TEXT,
    exit_code INTEGER,
    signal INTEGER,
    output_tail TEXT,
    line_count INTEGER NOT NULL DEFAULT 0
  )`,
  "CREATE INDEX job_runs_by_job ON job_runs (workspace_id, job, id)",
  `CREATE TABLE job_state (
    workspace_id TEXT NOT NULL,
    job TEXT NOT NULL,
    last_due_at INTEGER,
    thread_id TEXT,
    PRIMARY KEY (workspace_id, job)
  )`,
];

/** What the store runs for it (`Feature.migrations`). */
export const migrations: Migrations = { jobs: MIGRATIONS };

interface RunRow {
  id: string;
  workspaceId: string;
  job: string;
  trigger: string;
  startedBy: string | null;
  threadId: string | null;
  command: string | null;
  startedAt: number;
  endedAt: number | null;
  status: string;
  reason: string | null;
  exitCode: number | null;
  signal: number | null;
}

const RUN_COLUMNS = `id, workspace_id AS workspaceId, job, trigger, started_by AS startedBy, thread_id AS threadId,
  command, started_at AS startedAt, ended_at AS endedAt, status, reason, exit_code AS exitCode, signal`;

function runInfo(row: RunRow): RunInfo {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    job: row.job,
    trigger: row.trigger as RunTrigger,
    startedBy: row.startedBy === null ? null : (JSON.parse(row.startedBy) as CreatedBy),
    threadId: row.threadId,
    command: row.command,
    startedAt: row.startedAt,
    endedAt: row.endedAt,
    status: row.status as JobRunStatus,
    reason: row.reason,
    exitCode: row.exitCode,
    signal: row.signal,
  };
}

/** How a stored run ended. */
export interface RunEnd {
  endedAt: number;
  status: JobRunStatus;
  reason: string | null;
  exitCode: number | null;
  signal: number | null;
  tail: JobLine[];
  lineCount: number;
}

/** What the store keeps of a job. */
export interface JobRow {
  lastDueAt: number | null;
  threadId: string | null;
}

/** The jobs' tables. */
export class RunStore {
  readonly #db: Database;

  constructor(store: FeatureStore) {
    store.migrate("jobs", MIGRATIONS);
    this.#db = store.db;
  }

  /** At startup: runs left `running` died with the previous daemon (DMN-330); returns how many. */
  recover(now: number): number {
    return this.#db
      .query("UPDATE job_runs SET status = 'interrupted', ended_at = COALESCE(ended_at, $now) WHERE status = 'running'")
      .run({ now }).changes;
  }

  /** Stores a run as it starts, or one that ended as it began (skipped, failed to start). */
  insert(run: RunInfo): void {
    this.#db
      .query(
        `INSERT INTO job_runs (id, workspace_id, job, trigger, started_by, thread_id, command, started_at, ended_at,
           status, reason, exit_code, signal)
         VALUES ($id, $workspaceId, $job, $trigger, $startedBy, $threadId, $command, $startedAt, $endedAt, $status,
           $reason, $exitCode, $signal)`,
      )
      .run({
        id: run.id,
        workspaceId: run.workspaceId,
        job: run.job ?? "",
        trigger: run.trigger,
        startedBy: run.startedBy === undefined || run.startedBy === null ? null : JSON.stringify(run.startedBy),
        threadId: run.threadId ?? null,
        command: run.command ?? null,
        startedAt: run.startedAt,
        endedAt: run.endedAt ?? null,
        status: run.status,
        reason: run.reason ?? null,
        exitCode: run.exitCode ?? null,
        signal: run.signal ?? null,
      });
    if (run.status !== "running") this.#prune(run.workspaceId, run.job ?? "");
  }

  /** Records a run's end and forgets the job's oldest finished runs beyond {@link RUNS_KEPT}. */
  finish(run: RunInfo, end: RunEnd): void {
    this.#db
      .query(
        `UPDATE job_runs SET ended_at = $endedAt, status = $status, reason = $reason, exit_code = $exitCode,
           signal = $signal, output_tail = $tail, line_count = $lineCount, thread_id = $threadId WHERE id = $id`,
      )
      .run({
        id: run.id,
        endedAt: end.endedAt,
        status: end.status,
        reason: end.reason,
        exitCode: end.exitCode,
        signal: end.signal,
        tail: JSON.stringify(end.tail),
        lineCount: end.lineCount,
        threadId: run.threadId ?? null,
      });
    this.#prune(run.workspaceId, run.job ?? "");
  }

  #prune(workspaceId: string, job: string): void {
    this.#db
      .query(
        `DELETE FROM job_runs WHERE workspace_id = $workspaceId AND job = $job AND status != 'running' AND id NOT IN (
           SELECT id FROM job_runs WHERE workspace_id = $workspaceId AND job = $job AND status != 'running'
           ORDER BY started_at DESC, id DESC LIMIT $kept)`,
      )
      .run({ workspaceId, job, kept: RUNS_KEPT });
  }

  /** The newest finished run of a job that was not skipped. */
  lastRun(workspaceId: string, job: string): RunInfo | null {
    const row = this.#db
      .query<RunRow, { workspaceId: string; job: string }>(
        `SELECT ${RUN_COLUMNS} FROM job_runs WHERE workspace_id = $workspaceId AND job = $job
           AND status NOT IN ('running', 'skipped') ORDER BY started_at DESC, id DESC LIMIT 1`,
      )
      .get({ workspaceId, job });
    return row === null ? null : runInfo(row);
  }

  /** The kept runs of a job, newest first, before run `before` when given (PRT-203). */
  runs(
    workspaceId: string,
    job: string,
    before: string | undefined,
    limit: number,
  ): { runs: RunInfo[]; more: boolean } {
    const anchor =
      before === undefined
        ? null
        : this.#db
            .query<{ startedAt: number; id: string }, { id: string }>(
              "SELECT started_at AS startedAt, id FROM job_runs WHERE id = $id",
            )
            .get({ id: before });
    const rows = this.#db
      .query<RunRow, { workspaceId: string; job: string; at: number | null; id: string | null; limit: number }>(
        `SELECT ${RUN_COLUMNS} FROM job_runs WHERE workspace_id = $workspaceId AND job = $job
           AND ($at IS NULL OR started_at < $at OR (started_at = $at AND id < $id))
           ORDER BY started_at DESC, id DESC LIMIT $limit`,
      )
      .all({ workspaceId, job, at: anchor?.startedAt ?? null, id: anchor?.id ?? null, limit: limit + 1 });
    if (before !== undefined && anchor === null) return { runs: [], more: false };
    return { runs: rows.slice(0, limit).map(runInfo), more: rows.length > limit };
  }

  /** A stored run with its kept lines. */
  run(id: string): { run: RunInfo; tail: JobLine[]; lineCount: number } | undefined {
    const row = this.#db
      .query<RunRow & { outputTail: string | null; lineCount: number }, { id: string }>(
        `SELECT ${RUN_COLUMNS}, output_tail AS outputTail, line_count AS lineCount FROM job_runs WHERE id = $id`,
      )
      .get({ id });
    if (row === null) return undefined;
    const tail = row.outputTail === null ? [] : (JSON.parse(row.outputTail) as JobLine[]);
    return { run: runInfo(row), tail, lineCount: row.lineCount };
  }

  job(workspaceId: string, job: string): JobRow {
    return (
      this.#db
        .query<JobRow, { workspaceId: string; job: string }>(
          "SELECT last_due_at AS lastDueAt, thread_id AS threadId FROM job_state WHERE workspace_id = $workspaceId AND job = $job",
        )
        .get({ workspaceId, job }) ?? { lastDueAt: null, threadId: null }
    );
  }

  setLastDue(workspaceId: string, job: string, at: number): void {
    this.#db
      .query(
        `INSERT INTO job_state (workspace_id, job, last_due_at) VALUES ($workspaceId, $job, $at)
         ON CONFLICT (workspace_id, job) DO UPDATE SET last_due_at = $at`,
      )
      .run({ workspaceId, job, at });
  }

  setThread(workspaceId: string, job: string, threadId: string): void {
    this.#db
      .query(
        `INSERT INTO job_state (workspace_id, job, thread_id) VALUES ($workspaceId, $job, $threadId)
         ON CONFLICT (workspace_id, job) DO UPDATE SET thread_id = $threadId`,
      )
      .run({ workspaceId, job, threadId });
  }

  /** Deletes a workspace's runs and job state. */
  removeWorkspace(workspaceId: string): void {
    this.#db.query("DELETE FROM job_runs WHERE workspace_id = $workspaceId").run({ workspaceId });
    this.#db.query("DELETE FROM job_state WHERE workspace_id = $workspaceId").run({ workspaceId });
  }
}
