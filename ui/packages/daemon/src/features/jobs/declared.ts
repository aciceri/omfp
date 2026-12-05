/**
 * The runtime of declared jobs (port of the Rust daemon's `jobs/declared.rs`, DMN-323..DMN-336 and DMN-990..DMN-993):
 * each workspace's jobs come from its host's registry (`ctx.jobs.define` in `init.ts` or an eval) and are applied by
 * name; schedules (DMN-323, DMN-325) run on an injectable {@link Clock}, services are kept running with backoff
 * (DMN-326), command runs run on the {@link JobEngine} (DMN-327), prompt runs prompt a thread with the prompt's
 * settings (DMN-992, DMN-993) and tool list (DMN-1320), `run` jobs run their code in the workspace host (DMN-991), every run is stored
 * (DMN-330), and each workspace has its `jobs/<id>` topic (DMN-336) and its counts (DMN-335). `jobs.enable` overrides
 * a job's `enabled` in memory (PRT-350). A prompt run is a `job` span of its own, the prompt's trace inside it, and
 * counts in `omfp.job.runs` (DMN-1268); command and code runs get theirs from the {@link JobEngine}.
 *
 * Everything runs on the kernel's thread: a step that must not interleave with another runs synchronously, and a
 * job's `starting` mark covers the awaits of a start.
 */

import { rm } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { ThreadEvent } from "@omfp/core";
import type {
  CreatedBy,
  JobCounts,
  JobDefinition,
  JobPrompt,
  JobRunStatus,
  JobRuns,
  JobsEvent,
  JobsState,
  JobView,
  JobViewStatus,
  RunInfo,
  RunTrigger,
} from "@omfp/protocol";
import { context, type Span, trace } from "@opentelemetry/api";
import {
  type JobEnded,
  type JobOutput,
  type JobRun,
  type JobStop,
  type Registry,
  ThreadMethods,
  WorkspaceMethods,
} from "../../contracts.ts";
import type { CallContext, KernelContext } from "../../kernel/context.ts";
import { toErrorBody } from "../../kernel/errors.ts";
import type { EventLog } from "../../kernel/event-log.ts";
import { ulid } from "../../kernel/ids.ts";
import { LONG_CALL_DEADLINE_MS, type ThreadRuntime } from "../../kernel/threads.ts";
import { RpcFailure } from "../../rpc.ts";
import { tracer } from "../../telemetry/signals.ts";
import { isApprovalMode, rememberApprovalMode } from "../approvals.ts";
import { agentsNow, rememberWorkspaceChoice } from "../auth/models.ts";
import { admitMessage, threadTools } from "../threads.ts";
import type { Clock } from "./clock.ts";
import { latestBetween, nextAfter, parseSchedule, type Schedule } from "./cron.ts";
import { endJobSpan, type JobEngine, JobTopic, REPLAY_EVENTS, type RunExit, type VirtualJob } from "./engine.ts";
import type { RunStore } from "./store.ts";

/** A due time the scheduler reaches later than this is missed (DMN-325). */
export const MISSED_AFTER_MS = 60_000;
/** A service's first restart delay (DMN-326)… */
export const BACKOFF_FIRST_MS = 1_000;
/** …its longest… */
export const BACKOFF_MAX_MS = 60_000;
/** …and how long a run must last to reset it. */
export const LONG_RUN_MS = 60_000;
/** `jobs.runs` answers this many runs without `limit`, and at most {@link RUNS_MAX} (PRT-203). */
const RUNS_DEFAULT = 20;
const RUNS_MAX = 50;
const JOBS_CAPACITY = 256;

/** How the daemon reconciles a deliberately stopped run with the service's restart policy. */
type Kill =
  /** `jobs.kill`: a service stays stopped (DMN-326). */
  | "protocol"
  /** The job was removed or disabled (DMN-990). */
  | "teardown"
  /** A running service changed: it starts again with the new definition (DMN-990). */
  | "replace";

/** What a run runs. */
type RunKind = "command" | "prompt" | "run";

/** A run that runs now, of a declared job or of one torn down meanwhile. */
interface Running {
  job: string;
  info: RunInfo;
  kind: RunKind;
  kill?: Kill;
  /** First stop requested, independent of whether the service should restart. */
  stopReason?: string;
  /** The `job/<id>` topic of a `run` run. */
  virtual: VirtualJob | undefined;
}

/** A service between runs (DMN-326). */
interface Service {
  /** Killed through the protocol, or ended under `on-failure` without failing. */
  stopped: boolean;
  /** When it starts again. */
  waitingUntil: number | null;
  /** The delay of the next restart after a short run. */
  backoffMs: number;
  cancelRestart: (() => void) | undefined;
}

/** A declared job. */
interface Entry {
  /** The definition as declared, before `jobs.enable`'s override. */
  declared: JobDefinition;
  /** The definition in force: `declared` with the override. */
  def: JobDefinition;
  /** The job is code the workspace host runs. */
  code: boolean;
  runHash: string | undefined;
  /** The running run's id. */
  run: string | undefined;
  lastRun: RunInfo | null;
  /** DMN-325. */
  lastDueAt: number;
  nextAt: number | null;
  cancelSchedule: (() => void) | undefined;
  service: Service;
  /** Bumped when runtime settings change, so a run starting meanwhile is reconciled (DMN-990). */
  generation: number;
}

/** One workspace's declared jobs. */
interface Space {
  id: string;
  log: EventLog<JobsEvent, JobsState>;
  jobs: Map<string, Entry>;
  /** Why the workspace's declarations are not all in force: its init files that failed, invalid schedules. */
  error: string | null;
  runs: Map<string, Running>;
  /** The jobs a run is being started for, by name (DMN-324). */
  starting: Set<string>;
  /** `jobs.enable`'s overrides, by name, until the job's declaration changes (PRT-350). */
  overrides: Map<string, boolean>;
  counts: JobCounts | null;
  removed: boolean;
}

/** The `jobs/<workspaceId>` reducer (PRT-200). */
function applyJobs(state: JobsState, event: JobsEvent): JobsState {
  switch (event.kind) {
    case "jobs_set":
      return { jobs: event.jobs, error: event.error ?? null };
    case "job_updated": {
      const jobs = state.jobs.filter((job) => job.name !== event.job.name);
      const at = jobs.findIndex((job) => job.name > event.job.name);
      jobs.splice(at < 0 ? jobs.length : at, 0, event.job);
      return { ...state, jobs };
    }
    default:
      return state;
  }
}

/** `YYYY-MM-DD HH:MM` of `atMs` in local time (DMN-992). */
function localMinute(atMs: number): string {
  const at = new Date(atMs);
  const two = (value: number) => String(value).padStart(2, "0");
  return `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())} ${two(at.getHours())}:${two(at.getMinutes())}`;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Settings that affect execution or scheduling, rather than presentation (DMN-1452). */
function runtimeSettings({ command, cwd, enabled, missed, prompt, restart, schedule, trigger }: JobDefinition) {
  return {
    command: command ?? null,
    cwd: command == null ? null : (cwd ?? "."),
    enabled,
    missed: trigger === "schedule" ? missed : null,
    prompt: prompt ?? null,
    restart: trigger === "service" ? restart : null,
    schedule: trigger === "schedule" ? schedule : null,
    trigger,
  };
}

/** How a prompt run's turn ended. */
type PromptOutcome = { ok: true } | { ok: false; reason: string };

/** What the declared jobs need. */
export interface DeclaredDeps {
  k: KernelContext;
  engine: JobEngine;
  store: RunStore;
  clock: Clock;
}

/** The declared jobs of every workspace. */
export class DeclaredJobs {
  readonly #k: KernelContext;
  readonly #engine: JobEngine;
  readonly #store: RunStore;
  readonly #clock: Clock;
  readonly #spaces = new Map<string, Space>();
  readonly #countListeners = new Set<(workspaceId: string) => void>();
  #generations = 0;
  #closed = false;

  constructor({ k, engine, store, clock }: DeclaredDeps) {
    this.#k = k;
    this.#engine = engine;
    this.#store = store;
    this.#clock = clock;
  }

  /** Calls `listener` when a workspace's {@link counts} changed (DMN-335). */
  onCounts(listener: (workspaceId: string) => void): () => void {
    this.#countListeners.add(listener);
    return () => this.#countListeners.delete(listener);
  }

  /** A workspace's `JobCounts` (PRT-210); `null` without jobs and without an error. */
  counts(workspaceId: string): JobCounts | null {
    return this.#spaces.get(workspaceId)?.counts ?? null;
  }

  /** The log of `jobs/<id>` (DMN-336); `not_found` for an unknown workspace. */
  log(workspaceId: string): EventLog<JobsEvent, JobsState> {
    return this.#space(workspaceId).log;
  }

  /** `jobs.list` (PRT-202). */
  list(workspaceId: string): JobsState {
    return this.log(workspaceId).state;
  }

  /** `jobs.runs` (PRT-203): the kept runs of a job, declared or not, newest first. */
  runs(workspaceId: string, job: string, before: string | undefined, limit: number | undefined): JobRuns {
    this.#k.workspaces.require(workspaceId);
    return this.#store.runs(workspaceId, job, before, Math.min(limit ?? RUNS_DEFAULT, RUNS_MAX));
  }

  /** `jobs.run` (PRT-204): a run by hand, answered once it started. */
  run(workspaceId: string, job: string, startedBy: CreatedBy): Promise<RunInfo> {
    return this.#start(this.#space(workspaceId), job, "manual", startedBy, true);
  }

  /** `jobs.enable` (PRT-350): overrides the job's `enabled` until its declaration changes. */
  enable(workspaceId: string, name: string, enabled: boolean): JobView {
    const space = this.#space(workspaceId);
    const entry = space.jobs.get(name);
    if (entry === undefined) throw new RpcFailure("not_found", `no job ${name} declared in this workspace`);
    if (enabled === entry.declared.enabled) space.overrides.delete(name);
    else space.overrides.set(name, enabled);
    if (entry.def.enabled !== enabled) this.#change(space, name, entry, { ...entry.declared, enabled }, entry.code);
    this.#publish(space, name);
    return this.#view(space, name, entry);
  }

  /**
   * `jobs.kill` of a running declared run (DMN-326, DMN-992): `false` when `runId` is no such run. A command run is
   * killed as `jobs.kill` kills a job, a prompt run's turn is aborted, a `run` run's signal is aborted.
   */
  async kill(runId: string): Promise<boolean> {
    for (const space of this.#spaces.values()) {
      const running = space.runs.get(runId);
      if (running === undefined) continue;
      await this.#stop(space, running, "protocol", "stopped by jobs.kill");
      return true;
    }
    return false;
  }

  /** The `job/<id>` log of a stored run the engine no longer holds (DMN-330), if the store has it. */
  storedLog(runId: string): EventLog<unknown, JobTopic> | undefined {
    const stored = this.#store.run(runId);
    if (stored === undefined) return undefined;
    const { run, tail, lineCount } = stored;
    const topic = new JobTopic(
      {
        id: run.id,
        workspaceId: run.workspaceId,
        command: run.command ?? `run ${run.job ?? ""}`,
        startedAt: run.startedAt,
        status:
          run.status === "running"
            ? { state: "running" }
            : { state: "exited", code: run.exitCode ?? null, signal: run.signal ?? null, endedAt: run.endedAt ?? 0 },
      },
      tail,
      Math.max(0, lineCount - tail.length),
    );
    return this.#k.topics.log(`job/${run.id}`, topic, (state: JobTopic) => state, REPLAY_EVENTS);
  }

  /**
   * Applies what the workspace declares now (DMN-990): new and enabled jobs set up, removed and disabled ones torn
   * down (command and code runs killed, prompt runs left going). Changes to execution settings replace service
   * runs of commands or code, but presentation changes do not. Failed init files and invalid schedules are the state's
   * `error`.
   */
  apply(workspaceId: string, registry: Pick<Registry, "jobs" | "errors">): void {
    const space = this.#space(workspaceId);
    if (space.removed || this.#closed) return;
    const errors = registry.errors.map(({ file, message }) => `${file}: ${message}`);
    const now = this.#clock.now();
    const declared = new Map(registry.jobs.map((job) => [job.name, job]));
    for (const [name, entry] of [...space.jobs]) {
      if (declared.has(name)) continue;
      this.#tearDown(space, entry, "job removed");
      space.jobs.delete(name);
      space.overrides.delete(name);
    }
    for (const { name, job, run: code, runHash } of registry.jobs) {
      if (job.trigger === "schedule") {
        try {
          parseSchedule(job.schedule ?? "");
        } catch (error) {
          errors.push(`jobs.${name}.schedule: ${message(error)}`);
        }
      }
      const known = space.jobs.get(name);
      if (known === undefined) {
        const kept = this.#store.job(space.id, name);
        // A job first seen now never catches up on earlier times (DMN-325).
        const lastDueAt = kept.lastDueAt ?? now;
        if (kept.lastDueAt === null) this.#store.setLastDue(space.id, name, now);
        const def = this.#effective(space, name, job);
        const entry: Entry = {
          declared: job,
          def,
          code,
          runHash,
          // The running run is the workspace's by job name (DMN-324): a prompt run of an earlier declaration goes on.
          run: [...space.runs.values()].find((running) => running.job === name)?.info.id,
          lastRun: this.#store.lastRun(space.id, name),
          lastDueAt,
          nextAt: null,
          cancelSchedule: undefined,
          service: { stopped: false, waitingUntil: null, backoffMs: BACKOFF_FIRST_MS, cancelRestart: undefined },
          generation: ++this.#generations,
        };
        space.jobs.set(name, entry);
        this.#setUp(space, name, entry);
      } else if (!isDeepStrictEqual(known.declared, job) || known.code !== code || known.runHash !== runHash) {
        space.overrides.delete(name);
        known.declared = job;
        if (
          isDeepStrictEqual(runtimeSettings(known.def), runtimeSettings(job)) &&
          known.code === code &&
          known.runHash === runHash
        ) {
          known.def = job;
        } else {
          known.runHash = runHash;
          this.#change(space, name, known, job, code);
        }
      }
    }
    space.error = errors.length === 0 ? null : errors.join("\n");
    this.#publishAll(space);
  }

  /** A notice of a workspace host about a `run` run: a line it logged, or its end (DMN-991). */
  hostNotice(workspaceId: string, name: string, payload: unknown): void {
    const space = this.#spaces.get(workspaceId);
    if (space === undefined) return;
    if (name === "workspace.job_output") {
      const { runId, text } = payload as JobOutput;
      space.runs.get(runId)?.virtual?.line(text);
    } else if (name === "workspace.job_ended") {
      const ended = payload as JobEnded;
      this.#codeEnded(space, ended.runId, ended.error);
    }
  }

  /**
   * The workspace's host went away (DMN-994): the code runs it executed ended with it, `failed` (`killed` when the
   * daemon was stopping them), so a service restarts per its policy and the job can run again.
   */
  hostExited(workspaceId: string): void {
    const space = this.#spaces.get(workspaceId);
    if (space === undefined) return;
    for (const [runId, running] of [...space.runs]) {
      if (running.kind === "run") this.#codeEnded(space, runId, "the workspace host exited");
    }
  }

  /** A code run ended: returned (`error` undefined), threw, or was aborted or lost (`error`). */
  #codeEnded(space: Space, runId: string, error: string | undefined): void {
    const running = space.runs.get(runId);
    if (running?.virtual === undefined) return;
    if (error === undefined) {
      this.#finish(space, runId, "succeeded", null, running.virtual.end(0, false));
      return;
    }
    const killed = running.stopReason !== undefined;
    const exit = running.virtual.end(null, killed);
    this.#finish(space, runId, killed ? "killed" : "failed", running.stopReason ?? error, exit);
  }

  /** Tears the workspace's jobs down and forgets their runs and state. */
  async removeWorkspace(workspaceId: string): Promise<void> {
    const space = this.#spaces.get(workspaceId);
    if (space !== undefined) {
      space.removed = true;
      for (const entry of space.jobs.values()) this.#tearDown(space, entry, "workspace removed");
      this.#spaces.delete(workspaceId);
    }
    this.#store.removeWorkspace(workspaceId);
    await this.#engine.killWorkspace(workspaceId);
  }

  /** Ends the runs before the store closes; no new run starts and no timer fires (DMN-1454). */
  async close(): Promise<void> {
    this.#closed = true;
    for (const space of this.#spaces.values()) {
      for (const entry of space.jobs.values()) {
        entry.cancelSchedule?.();
        this.#cancelService(entry);
      }
      // The kernel closes thread and workspace hosts after invoking its stop listeners.
      for (const [runId, running] of space.runs) {
        if (running.kind === "command") continue;
        const reason = running.stopReason ?? "daemon stopping";
        this.#finish(space, runId, "killed", reason, running.virtual?.end(null, true));
      }
    }
    await this.#engine.close();
    for (const space of this.#spaces.values()) {
      // The engine has a bounded shutdown even if an escaped child keeps the output pipes open.
      for (const [runId, running] of space.runs) {
        const topic = this.#engine.get(runId)?.log.state;
        const reason = running.stopReason ?? "daemon stopping";
        this.#finish(space, runId, "killed", reason, {
          code: null,
          signal: null,
          endedAt: this.#clock.now(),
          killed: true,
          stopReason: reason,
          tail: topic?.tail() ?? [],
          lineCount: topic?.lineCount ?? 0,
        });
      }
    }
  }

  #space(workspaceId: string): Space {
    const known = this.#spaces.get(workspaceId);
    if (known !== undefined) return known;
    this.#k.workspaces.require(workspaceId);
    const space: Space = {
      id: workspaceId,
      log: this.#k.topics.log(`jobs/${workspaceId}`, { jobs: [], error: null }, applyJobs, JOBS_CAPACITY),
      jobs: new Map(),
      error: null,
      runs: new Map(),
      starting: new Set(),
      overrides: new Map(),
      counts: null,
      removed: false,
    };
    this.#spaces.set(workspaceId, space);
    return space;
  }

  #effective(space: Space, name: string, declared: JobDefinition): JobDefinition {
    const enabled = space.overrides.get(name);
    return enabled === undefined || enabled === declared.enabled ? declared : { ...declared, enabled };
  }

  #kind(entry: Pick<Entry, "def" | "code">): RunKind | undefined {
    if (entry.def.command !== null && entry.def.command !== undefined) return "command";
    if (entry.def.prompt !== null && entry.def.prompt !== undefined) return "prompt";
    return entry.code ? "run" : undefined;
  }

  // ── Views and publishing ─────────────────────────────────────────────────────────────────────────────────────

  #status(entry: Entry): JobViewStatus {
    if (entry.run !== undefined) return "running";
    if (!entry.def.enabled) return "disabled";
    if (entry.service.waitingUntil !== null) return "waiting";
    if (entry.def.trigger === "service" && entry.service.stopped) return "stopped";
    return "idle";
  }

  #view(space: Space, name: string, entry: Entry): JobView {
    const nextAt =
      entry.def.trigger === "schedule" && entry.def.enabled
        ? entry.nextAt
        : entry.def.trigger === "service"
          ? entry.service.waitingUntil
          : null;
    return {
      name,
      job: entry.def,
      status: this.#status(entry),
      run: entry.run === undefined ? null : (space.runs.get(entry.run)?.info ?? null),
      lastRun: entry.lastRun,
      nextAt,
    };
  }

  #state(space: Space): JobsState {
    const jobs = [...space.jobs.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([name, entry]) => this.#view(space, name, entry));
    return { jobs, error: space.error };
  }

  /** Publishes the whole state as `jobs_set` when it changed (DMN-336), and the counts. */
  #publishAll(space: Space): void {
    const state = this.#state(space);
    if (JSON.stringify(state) !== JSON.stringify(space.log.state)) {
      space.log.push({ kind: "jobs_set", jobs: state.jobs, error: state.error ?? null });
    }
    this.#publishCounts(space);
  }

  /** Publishes `job_updated` when the job's view changed (DMN-336), and the counts. */
  #publish(space: Space, name: string): void {
    const entry = space.jobs.get(name);
    if (entry !== undefined && !space.removed) {
      const view = this.#view(space, name, entry);
      const current = space.log.state.jobs.find((job) => job.name === name);
      if (JSON.stringify(current) !== JSON.stringify(view)) space.log.push({ kind: "job_updated", job: view });
    }
    this.#publishCounts(space);
  }

  #publishCounts(space: Space): void {
    const counts = space.removed ? null : this.#countsOf(space);
    if (JSON.stringify(counts) === JSON.stringify(space.counts)) return;
    space.counts = counts;
    for (const listener of [...this.#countListeners]) listener(space.id);
  }

  /** PRT-210: `null` without jobs and without an error. */
  #countsOf(space: Space): JobCounts | null {
    const counts: JobCounts = {
      total: 0,
      manual: 0,
      schedule: 0,
      service: 0,
      running: 0,
      failing: 0,
      error: space.error !== null,
    };
    for (const entry of space.jobs.values()) {
      counts.total += 1;
      counts[entry.def.trigger] += 1;
      if (entry.run !== undefined) counts.running += 1;
      if (entry.def.enabled && entry.lastRun?.status === "failed") counts.failing += 1;
    }
    return counts.total > 0 || counts.error ? counts : null;
  }

  // ── Setting jobs up ──────────────────────────────────────────────────────────────────────────────────────────

  /**
   * Sets up an enabled job (DMN-990): a schedule waits for its next time, a service starts — or, while a run of it is
   * still being killed, starts once that run ended (DMN-326).
   */
  #setUp(space: Space, name: string, entry: Entry): void {
    if (!entry.def.enabled) return;
    if (entry.def.trigger === "schedule") {
      let schedule: Schedule;
      try {
        schedule = parseSchedule(entry.def.schedule ?? "");
      } catch {
        return;
      }
      this.#arm(space, name, entry, schedule);
    } else if (entry.def.trigger === "service") {
      entry.service.stopped = false;
      const running = entry.run === undefined ? undefined : space.runs.get(entry.run);
      // A run being killed, whatever its trigger, makes way for the enabled service when it ends.
      if (running?.kill !== undefined) running.kill = "replace";
      if (entry.run === undefined && !space.starting.has(name) && entry.service.waitingUntil === null) {
        queueMicrotask(() => void this.#background(space, name, "service"));
      }
    }
  }

  /**
   * Applies new execution settings (DMN-990). A running command or code service makes way for the new definition;
   * other runs of enabled jobs keep going. Timers follow the new definition.
   */
  #change(space: Space, name: string, entry: Entry, def: JobDefinition, code: boolean): void {
    entry.generation = ++this.#generations;
    entry.cancelSchedule?.();
    entry.cancelSchedule = undefined;
    entry.nextAt = null;
    const effective = this.#effective(space, name, def);
    if (!effective.enabled) {
      this.#tearDown(space, entry, "job disabled");
      entry.def = effective;
      entry.code = code;
      return;
    }
    if (effective.trigger !== "service") this.#cancelService(entry);
    const running = entry.run === undefined ? undefined : space.runs.get(entry.run);
    if (running !== undefined && entry.def.trigger === "service" && running.kind !== "prompt") {
      // Its end starts the service again if the job still is one (`#afterEnd`).
      void this.#stop(space, running, "replace", "definition changed");
    }
    // Enabled again: times while it was disabled are never run nor caught up (DMN-325).
    if (!entry.def.enabled) {
      entry.lastDueAt = this.#clock.now();
      this.#store.setLastDue(space.id, name, entry.lastDueAt);
    }
    entry.def = effective;
    entry.code = code;
    if (effective.trigger === "service") entry.service.backoffMs = BACKOFF_FIRST_MS;
    this.#setUp(space, name, entry);
  }

  /** Stops what sets the job up (DMN-990): its timers, and its running command or code run. */
  #tearDown(space: Space, entry: Entry, reason: string): void {
    entry.cancelSchedule?.();
    entry.cancelSchedule = undefined;
    entry.nextAt = null;
    this.#cancelService(entry);
    const running = entry.run === undefined ? undefined : space.runs.get(entry.run);
    if (running !== undefined && running.kind !== "prompt") {
      void this.#stop(space, running, "teardown", reason);
    }
  }

  #cancelService(entry: Entry): void {
    entry.service.waitingUntil = null;
    entry.service.cancelRestart?.();
    entry.service.cancelRestart = undefined;
  }

  // ── The scheduler (DMN-323, DMN-325) ─────────────────────────────────────────────────────────────────────────

  #arm(space: Space, name: string, entry: Entry, schedule: Schedule): void {
    const due = nextAfter(schedule, entry.lastDueAt);
    entry.nextAt = due ?? null;
    if (due === undefined) return;
    entry.cancelSchedule = this.#clock.at(due, () => this.#due(space, name, schedule, due));
  }

  #due(space: Space, name: string, schedule: Schedule, due: number): void {
    const entry = space.jobs.get(name);
    if (entry === undefined || this.#closed || space.removed) return;
    entry.cancelSchedule = undefined;
    const now = this.#clock.now();
    const missed = now - due > MISSED_AFTER_MS;
    // Every time missed meanwhile counts as handled (DMN-325): the latest one is found without walking the backlog.
    const latest = missed ? (latestBetween(schedule, due, now) ?? due) : due;
    entry.lastDueAt = latest;
    this.#store.setLastDue(space.id, name, latest);
    // The next time is published before the run this one starts (DMN-336).
    this.#arm(space, name, entry, schedule);
    this.#publish(space, name);
    const trigger: RunTrigger | undefined = missed ? (entry.def.missed === "run" ? "missed" : undefined) : "schedule";
    if (trigger !== undefined) void this.#background(space, name, trigger);
  }

  // ── Runs ─────────────────────────────────────────────────────────────────────────────────────────────────────

  /** Starts a run nobody waits for; a failure is logged. */
  async #background(space: Space, name: string, trigger: RunTrigger): Promise<void> {
    try {
      await this.#start(space, name, trigger, null, false);
    } catch (error) {
      if (!this.#closed && !space.removed) this.#k.log(`job ${name}: cannot start a run: ${message(error)}`);
    }
  }

  /**
   * Starts a run of the job (DMN-324): `manual` (`jobs.run`) answers `conflict` where a due time records a `skipped`
   * run.
   */
  async #start(
    space: Space,
    name: string,
    trigger: RunTrigger,
    startedBy: CreatedBy | null,
    manual: boolean,
  ): Promise<RunInfo> {
    if (space.removed || this.#closed) {
      throw new RpcFailure("internal", "the daemon is shutting down or the workspace is gone");
    }
    const entry = space.jobs.get(name);
    if (entry === undefined) throw new RpcFailure("not_found", `no job ${name} declared in this workspace`);
    if (!entry.def.enabled) throw new RpcFailure("conflict", `job ${name} is disabled`);
    const run: RunInfo = {
      id: ulid(),
      workspaceId: space.id,
      job: name,
      trigger,
      startedBy,
      threadId: null,
      command: entry.def.command ?? null,
      startedAt: this.#clock.now(),
      endedAt: null,
      status: "running",
      reason: null,
      exitCode: null,
      signal: null,
    };
    if (entry.run !== undefined || space.starting.has(name)) {
      if (manual) throw new RpcFailure("conflict", `job ${name} is running`);
      return this.#skip(space, name, run, "running");
    }
    space.starting.add(name);
    if (trigger === "manual" || trigger === "service") {
      // A run by hand starts a stopped or waiting service at once, its backoff reset (PRT-204).
      if (manual) entry.service.backoffMs = BACKOFF_FIRST_MS;
      this.#cancelService(entry);
      entry.service.stopped = false;
    }
    const { def, generation } = entry;
    switch (this.#kind(entry)) {
      case "command":
        return this.#startCommand(space, name, def, run, generation);
      case "prompt":
        return this.#startPrompt(space, name, def, run, manual, generation);
      case "run":
        return this.#startCode(space, name, run, generation);
      default:
        this.#release(space, name, run, generation);
        throw new RpcFailure("internal", `job ${name} has no action`);
    }
  }

  /**
   * Clears a job's `starting` mark when its start gave up (DMN-324): a job changed meanwhile is reconciled at once
   * (DMN-990), an unchanged service restarts after its backoff as after a failed run (DMN-326).
   */
  #release(space: Space, name: string, run: RunInfo, generation: number): void {
    space.starting.delete(name);
    this.#publish(space, name);
    const gaveUp: RunInfo = { ...run, status: "failed", endedAt: this.#clock.now() };
    this.#afterEnd(space, name, gaveUp, this.#changedSince(space, name, generation));
  }

  /** `replace` when the job's definition changed since `generation` (a start under it must start again). */
  #changedSince(space: Space, name: string, generation: number): Kill | undefined {
    const entry = space.jobs.get(name);
    return entry !== undefined && entry.generation !== generation ? "replace" : undefined;
  }

  /** Records `run` as `skipped` for `reason`, started and ended now (DMN-324). */
  #skip(space: Space, name: string, run: RunInfo, reason: string): RunInfo {
    const now = this.#clock.now();
    const skipped: RunInfo = { ...run, id: ulid(), startedAt: now, endedAt: now, status: "skipped", reason };
    this.#recordEnded(space, name, skipped, false);
    return skipped;
  }

  /** Stores a run that ended as it began and publishes `run_ended` (DMN-336); `reserved`: it holds `starting`. */
  #recordEnded(space: Space, name: string, run: RunInfo, reserved: boolean): void {
    if (reserved) space.starting.delete(name);
    if (space.removed || this.#closed) return;
    this.#store.insert(run);
    space.log.push({ kind: "run_ended", run });
    const entry = space.jobs.get(name);
    if (run.status !== "skipped" && entry !== undefined) entry.lastRun = run;
    this.#publish(space, name);
  }

  /**
   * Stores a running run and publishes `run_started` then the job (DMN-336); it is the job's run by name (DMN-324). A
   * run started under a definition that is no longer the job's is reconciled (DMN-990): killed if the job was removed
   * or disabled meanwhile, a service run killed and started again if the job still is an enabled service.
   */
  #register(space: Space, name: string, run: RunInfo, kind: RunKind, generation: number, virtual?: VirtualJob): void {
    this.#store.insert(run);
    space.starting.delete(name);
    const entry = space.jobs.get(name);
    if (entry !== undefined) entry.run = run.id;
    const running: Running = { job: name, info: run, kind, virtual };
    space.runs.set(run.id, running);
    if (!space.removed) {
      space.log.push({ kind: "run_started", run });
      this.#publish(space, name);
    }
    if (kind === "prompt") return;
    if (space.removed || entry === undefined) void this.#stop(space, running, "teardown", "job removed");
    else if (!entry.def.enabled) void this.#stop(space, running, "teardown", "job disabled");
    else if (entry.generation !== generation && run.trigger === "service")
      void this.#stop(space, running, "replace", "definition changed");
  }

  /** A command run (DMN-327): a job of the engine in its `cwd`, its id the run's. */
  #startCommand(space: Space, name: string, def: JobDefinition, run: RunInfo, generation: number): RunInfo {
    const workspace = this.#k.workspaces.require(space.id);
    const folder = resolve(workspace.path, def.cwd ?? ".");
    const inside = relative(workspace.path, folder);
    try {
      if (inside.startsWith("..") || isAbsolute(inside)) {
        throw new RpcFailure("bad_request", `job ${name}: its cwd leaves the workspace folder`);
      }
      const runId = { current: "" };
      const job = this.#engine.start({
        workspaceId: space.id,
        folder,
        command: def.command ?? "",
        onExit: (exit) => this.#commandEnded(space, runId.current, exit),
      });
      runId.current = job.id;
      const started: RunInfo = { ...run, id: job.id, startedAt: job.startedAt };
      this.#register(space, name, started, "command", generation);
      return started;
    } catch (error) {
      const failed: RunInfo = { ...run, status: "failed", endedAt: run.startedAt, reason: message(error) };
      this.#recordEnded(space, name, failed, true);
      this.#afterEnd(space, name, failed, undefined);
      return failed;
    }
  }

  #commandEnded(space: Space, runId: string, exit: RunExit): void {
    const status: JobRunStatus = exit.killed ? "killed" : exit.code === 0 ? "succeeded" : "failed";
    this.#finish(space, runId, status, exit.stopReason, exit);
  }

  /** A run of code in the workspace host (DMN-991): `workspace.job_run`, its lines and end as the host's notices. */
  async #startCode(space: Space, name: string, run: RunInfo, generation: number): Promise<RunInfo> {
    const virtual = this.#engine.virtual(space.id, run.id, `run ${name}`);
    this.#register(space, name, run, "run", generation, virtual);
    try {
      await this.#k.workspaces.call(space.id, WorkspaceMethods.jobRun, { name, runId: run.id } satisfies JobRun);
    } catch (error) {
      this.#codeEnded(space, run.id, message(error));
    }
    // A start the host refused ended the run already: the stored one says how.
    return space.runs.get(run.id)?.info ?? this.#store.run(run.id)?.run ?? run;
  }

  /** A prompt run (DMN-992): a new thread with the text as its first message, or the text sent to the job's thread. */
  async #startPrompt(
    space: Space,
    name: string,
    def: JobDefinition,
    run: RunInfo,
    manual: boolean,
    generation: number,
  ): Promise<RunInfo> {
    const prompt = def.prompt;
    if (prompt === null || prompt === undefined) throw new RpcFailure("internal", `job ${name} has no prompt`);
    const reuse = prompt.thread === "reuse";
    // The tool list of a thread the run creates (DMN-1320), checked as `threads.create` checks it.
    let tools: string[] | null = null;
    if (prompt.tools !== null && prompt.tools !== undefined) {
      try {
        const listed: unknown = prompt.tools;
        if (!Array.isArray(listed)) throw new RpcFailure("bad_request", `job ${name}: \`tools\` must be an array`);
        tools = await threadTools(
          this.#k.workspaces.require(space.id),
          listed,
          (why) => new RpcFailure("bad_request", `job ${name}: ${why}`),
        );
      } catch (error) {
        const failed: RunInfo = {
          ...run,
          status: "failed",
          endedAt: this.#clock.now(),
          reason: toErrorBody(error).message,
        };
        this.#recordEnded(space, name, failed, true);
        this.#afterEnd(space, name, failed, this.#changedSince(space, name, generation));
        if (manual) throw error;
        return failed;
      }
    }
    if (this.#closed) {
      space.starting.delete(name);
      throw new RpcFailure("internal", "the daemon is shutting down");
    }
    let thread: ThreadRuntime | undefined;
    if (reuse) {
      const kept = this.#store.job(space.id, name).threadId;
      thread = kept === null ? undefined : this.#k.threads.get(kept);
      // A thread moved to another workspace, or archived, makes way for a new one; so does one whose tools are not
      // the job's now (DMN-1320).
      if (
        thread !== undefined &&
        (thread.row.workspaceId !== space.id ||
          thread.row.archivedAt !== null ||
          JSON.stringify(thread.row.tools) !== JSON.stringify(tools))
      ) {
        thread = undefined;
      }
    }
    if (thread !== undefined && isBusy(thread)) {
      if (manual) {
        this.#release(space, name, run, generation);
        throw new RpcFailure("conflict", `the thread of job ${name} is busy`);
      }
      const skipped = this.#skip(space, name, { ...run, threadId: thread.id }, "busy");
      this.#release(space, name, run, generation);
      return skipped;
    }
    const created = thread === undefined;
    thread ??= this.#k.threads.create({
      workspaceId: space.id,
      title: reuse ? name : `${name} · ${localMinute(run.startedAt)}`,
      client: null,
      createdBy: { kind: "job", job: name },
      ...(tools === null ? {} : { tools }),
      // A disposable thread (DMN-1403) goes once the run settled; the run keeps its id.
      ...(prompt.ephemeral === true && !reuse && { ephemeral: true }),
    });
    // A new thread takes the workspace's default model, unless the job sets its own later (DMN-1362).
    if (created) rememberWorkspaceChoice(this.#k, thread.id, agentsNow(this.#k, space.id));
    const started: RunInfo = { ...run, threadId: thread.id };
    const outcome = this.#follow(thread);
    const span = tracer().startSpan("job", {
      attributes: {
        "omfp.job.id": run.id,
        "omfp.workspace.id": space.id,
        "omfp.job.name": name,
        "omfp.job.kind": "prompt",
      },
    });
    try {
      await context.with(trace.setSpan(context.active(), span), async () => {
        await thread.start();
        if (created) await this.#applySettings(space, name, thread, prompt);
        await thread.prompt({ text: prompt.text });
      });
    } catch (error) {
      endJobSpan(span, "failed", toErrorBody(error).message);
      outcome.stop();
      // A thread the run made that cannot start, take the job's settings or its prompt is not kept (DMN-211): a
      // failing job leaves no thread behind per attempt.
      if (created) this.#k.threads.remove(thread.id);
      const failed: RunInfo = {
        ...started,
        threadId: created ? null : thread.id,
        status: "failed",
        endedAt: this.#clock.now(),
        reason: toErrorBody(error).message,
      };
      this.#recordEnded(space, name, failed, true);
      // A service restarts after its backoff (DMN-326), or at once when it changed meanwhile (DMN-990).
      this.#afterEnd(space, name, failed, this.#changedSince(space, name, generation));
      // Nor its folder (`<data>/threads/<id>`, its sessions), once the run's end is recorded.
      if (created) await rm(dirname(thread.sessionDir), { recursive: true, force: true });
      if (manual) throw error;
      return failed;
    }
    if (this.#closed) {
      outcome.stop();
      space.starting.delete(name);
      endJobSpan(span, "killed");
      throw new RpcFailure("internal", "the daemon is shutting down");
    }
    admitMessage(this.#k, thread, prompt.text);
    if (created && reuse) this.#store.setThread(space.id, name, thread.id);
    this.#register(space, name, started, "prompt", generation);
    void outcome.ended.then((result) => this.#promptEnded(space, started.id, result, span));
    return started;
  }

  /**
   * The prompt's settings on a thread the run created (DMN-993): its approval mode stored for the thread, its model
   * (`provider/id`) and thinking level set as `thread.set_model` / `thread.set_thinking` set them.
   */
  async #applySettings(space: Space, name: string, thread: ThreadRuntime, prompt: JobPrompt): Promise<void> {
    const as: CallContext = {
      client: `job/${name}`,
      connection: null,
      principal: { kind: "workspace", workspaceId: space.id },
    };
    const { approvalMode, model, thinkingLevel } = prompt;
    if (approvalMode !== null && approvalMode !== undefined) {
      if (!isApprovalMode(approvalMode)) {
        throw new RpcFailure("bad_request", `job ${name}: unknown approval mode \`${approvalMode}\``);
      }
      rememberApprovalMode(this.#k, thread.id, approvalMode);
    }
    if (model !== null && model !== undefined) {
      const slash = model.indexOf("/");
      if (slash <= 0 || slash === model.length - 1) {
        throw new RpcFailure("bad_request", `job ${name}: the model \`${model}\` is not \`provider/id\``);
      }
      const params = { threadId: thread.id, provider: model.slice(0, slash), modelId: model.slice(slash + 1) };
      await this.#k.methods.call("thread.set_model", params, as);
    }
    if (thinkingLevel !== null && thinkingLevel !== undefined) {
      await this.#k.methods.call("thread.set_thinking", { threadId: thread.id, level: thinkingLevel }, as);
    }
  }

  /** Follows a thread until its agent settled after a run, or its host went away. */
  #follow(thread: ThreadRuntime): { ended: Promise<PromptOutcome>; stop(): void } {
    const { promise, resolve } = Promise.withResolvers<PromptOutcome>();
    let started = false;
    let failure: string | undefined;
    const stop = this.#k.threads.onThreadEvent(thread.id, (event: ThreadEvent) => {
      if (event.kind === "process" && (event.state.state === "stopped" || event.state.state === "failed")) {
        stop();
        resolve({ ok: false, reason: "the thread's agent stopped before the prompt ended" });
        return;
      }
      if (event.kind !== "pi") return;
      const pi = event.event;
      if (pi.type === "agent_start") {
        started = true;
      } else if (pi.type === "message_end" && pi.message.role === "assistant") {
        const reply = pi.message;
        failure = reply.stopReason === "error" ? (reply.errorMessage ?? "the model failed") : undefined;
      } else if (pi.type === "agent_settled" && started) {
        stop();
        resolve(
          pi.aborted
            ? { ok: false, reason: "aborted" }
            : failure === undefined
              ? { ok: true }
              : { ok: false, reason: failure },
        );
      }
    });
    return { ended: promise, stop };
  }

  /** A prompt run's turn ended (DMN-992): `succeeded`, else `failed` (`killed` when `jobs.kill` aborted it). */
  #promptEnded(space: Space, runId: string, outcome: PromptOutcome, span: Span): void {
    if (this.#closed) {
      endJobSpan(span, "killed");
      return;
    }
    const stopReason = space.runs.get(runId)?.stopReason;
    if (outcome.ok) {
      endJobSpan(span, "exited");
      this.#finish(space, runId, "succeeded", null, undefined);
    } else if (stopReason !== undefined) {
      endJobSpan(span, "killed");
      this.#finish(space, runId, "killed", stopReason, undefined);
    } else {
      endJobSpan(span, "failed", outcome.reason);
      this.#finish(space, runId, "failed", outcome.reason, undefined);
    }
  }

  /** Stops a running run: kills its command, aborts its turn, aborts its code's signal. */
  async #stop(space: Space, running: Running, kill: Kill, reason: string): Promise<void> {
    running.kill = kill;
    running.stopReason ??= reason;
    const runId = running.info.id;
    try {
      if (running.kind === "command") {
        this.#engine.kill(runId, running.stopReason);
      } else if (running.kind === "prompt") {
        const thread = running.info.threadId === null ? undefined : this.#k.threads.get(running.info.threadId ?? "");
        if (thread !== undefined && thread.hostState === "running")
          await thread.call(ThreadMethods.abort, null, LONG_CALL_DEADLINE_MS);
      } else {
        await this.#k.workspaces.call(space.id, WorkspaceMethods.jobStop, { runId } satisfies JobStop);
      }
    } catch (error) {
      this.#k.log(`job ${running.job}: cannot stop run ${runId}: ${message(error)}`);
    }
  }

  /**
   * Records the end of a running run — with its output for a command or code run — publishes `run_ended` then the
   * job (DMN-336), and restarts a service (DMN-326).
   */
  #finish(space: Space, runId: string, status: JobRunStatus, reason: string | null, exit: RunExit | undefined): void {
    const running = space.runs.get(runId);
    if (running === undefined || space.removed) return;
    space.runs.delete(runId);
    const run: RunInfo = {
      ...running.info,
      status,
      reason,
      exitCode: exit?.code ?? null,
      signal: exit?.signal ?? null,
      endedAt: exit?.endedAt ?? this.#clock.now(),
    };
    this.#store.finish(run, {
      endedAt: run.endedAt ?? run.startedAt,
      status,
      reason,
      exitCode: run.exitCode ?? null,
      signal: run.signal ?? null,
      tail: exit?.tail ?? [],
      lineCount: exit?.lineCount ?? 0,
    });
    space.log.push({ kind: "run_ended", run });
    const entry = space.jobs.get(running.job);
    if (entry !== undefined && entry.run === runId) {
      entry.run = undefined;
      entry.lastRun = run;
    }
    this.#publish(space, running.job);
    this.#afterEnd(space, running.job, run, running.kill);
  }

  /**
   * What a service does once its run ended (DMN-326): starts again per `restart` after its backoff, at once when it
   * changed, never after `jobs.kill`.
   */
  #afterEnd(space: Space, name: string, run: RunInfo, kill: Kill | undefined): void {
    if (this.#closed || space.removed) return;
    const entry = space.jobs.get(name);
    if (
      entry === undefined ||
      entry.def.trigger !== "service" ||
      !entry.def.enabled ||
      entry.run !== undefined ||
      space.starting.has(name)
    ) {
      return;
    }
    if (kill === "teardown") return;
    if (kill === "replace") {
      void this.#background(space, name, "service");
      return;
    }
    if (kill === "protocol" || (entry.def.restart === "on-failure" && run.status !== "failed")) {
      entry.service.stopped = true;
      this.#publish(space, name);
      return;
    }
    const lasted = (run.endedAt ?? run.startedAt) - run.startedAt;
    if (lasted >= LONG_RUN_MS) entry.service.backoffMs = BACKOFF_FIRST_MS;
    const delay = entry.service.backoffMs;
    if (lasted < LONG_RUN_MS) entry.service.backoffMs = Math.min(entry.service.backoffMs * 2, BACKOFF_MAX_MS);
    const at = this.#clock.now() + delay;
    entry.service.waitingUntil = at;
    entry.service.cancelRestart = this.#clock.at(at, () => {
      entry.service.cancelRestart = undefined;
      if (space.jobs.get(name) !== entry) return;
      void this.#background(space, name, "service");
    });
    this.#publish(space, name);
  }
}

/** A reused thread that cannot take a prompt now (DMN-992). */
function isBusy(thread: ThreadRuntime): boolean {
  const state = thread.state;
  return state.process.state === "starting" || !state.settled || state.interactions.length > 0;
}
