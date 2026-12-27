/**
 * Jobs (DMN-080, DMN-081, DMN-162, DMN-215, DMN-323..DMN-336, DMN-990..DMN-993, PRT-041, PRT-200..PRT-204, PRT-210,
 * PRT-350..PRT-354, AGT-320..AGT-325, AGT-460..AGT-466): shell commands the daemon runs for a workspace (`jobs.start`,
 * transient runs, `job/<id>`), the jobs a workspace declares in its registry (`ctx.jobs.define`: by hand, on a schedule
 * or as a service; a command, a prompt or code) with their runs in the store (`jobs/<id>`, `jobs.list`, `jobs.runs`,
 * `jobs.run`, `jobs.kill`, `jobs.enable`), the counts on each workspace (PRT-210), and the jobs agents start in the
 * background (named, unique by name among their thread's running jobs; their readiness, `jobs.agent_ready`; their
 * notified lines; `jobs.output` and `jobs.kill` by id or name; `job://`; their tool runs' updates, their ends told to
 * the thread's host, listed on their thread's summary), killed when their thread is stopped with `cascade` or deleted.
 * The scheduler follows `DaemonOptions.clock` (the wall clock by default).
 */

import type { CreatedBy, JobInfo, JobOutput, JobProgress, JobRuns, JobsState, JobView, RunInfo } from "@omfp/protocol";
import { WorkspaceNotices } from "../contracts.ts";
import type { CallContext, KernelContext } from "../kernel/context.ts";
import { Params } from "../kernel/errors.ts";
import { LAUNCH_ENV } from "../kernel/script-env.ts";
import { RpcFailure } from "../rpc.ts";
import { backgroundJob, followAgentJobs } from "./jobs/agents.ts";
import { systemClock } from "./jobs/clock.ts";
import {
  AGENT_JOB_PROGRESS,
  AGENT_JOB_READY,
  AGENT_JOBS,
  type AgentJobIds,
  DEFAULT_NOTIFY_MAX_LINES,
  DEFAULT_NOTIFY_WINDOW_SECONDS,
  DEFAULT_PATTERN_TIMEOUT_MS,
  DEFAULT_READY_TIMEOUT_SECONDS,
  type JobReady,
  OUTPUT_CHARS,
  PROGRESS_NOTE_CHARS,
} from "./jobs/contract.ts";
import { DeclaredJobs } from "./jobs/declared.ts";
import { type Job, JobEngine } from "./jobs/engine.ts";
import { serveJobUris } from "./jobs/job-uri.ts";
import { listAgentJobs } from "./jobs/listed.ts";
import { RunStore } from "./jobs/store.ts";
import { JobNotices, waitReady } from "./jobs/watch.ts";

/** `job_start`'s longest `ready` wait. */
const READY_MAX_MS = 3_600_000;

/**
 * The background jobs agents started, for the features that close threads (`threads.archive`, `threads.delete`) and
 * that wait for a thread to be done (`subagents`).
 */
export interface AgentJobs {
  /** The running jobs the agent of `threadId` started, as runs (DMN-1075). */
  running(threadId: string): RunInfo[];
  /** Includes retiring jobs and ends that will wake the agent. */
  pending(threadId: string): boolean;
  /** Cancels the thread's jobs. True once their outputs close and their process groups are empty. */
  kill(threadId: string): Promise<boolean>;
  /** Leaves them running when the thread is removed next (`jobs: "keep"`). */
  keep(threadId: string): void;
}

const agentJobs = new WeakMap<KernelContext, AgentJobs>();

/** The agents' background jobs of `k`; `undefined` without this feature. */
export function agentJobsOf(k: KernelContext): AgentJobs | undefined {
  return agentJobs.get(k);
}

export function install(k: KernelContext): void {
  const clock = k.options.clock ?? systemClock;
  const engine = new JobEngine(
    (name, state, apply, capacity) => k.topics.log(name, state, apply, capacity),
    () => clock.now(),
    // The environment the daemon started with, and how to reach it (DMN-1411).
    () => ({ ...LAUNCH_ENV, ...k.scriptEnv() }),
  );
  const store = new RunStore(k.store);
  const interrupted = store.recover(clock.now());
  if (interrupted > 0) k.log(`jobs: ${interrupted} run(s) left running by the previous daemon are interrupted`);
  const declared = new DeclaredJobs({ k, engine, store, clock });
  // Before the ends are followed: a job's last notified lines reach its agent before its end.
  const notices = new JobNotices(k, engine);
  const ends = followAgentJobs(k, engine, (job) => notices.ended(job));
  serveJobUris(k, engine, () => clock.now());
  listAgentJobs(k, engine);
  /** Threads whose next removal keeps their agent's jobs. */
  const kept = new Set<string>();
  // DMN-162, AGT-325: a cascade stop or a deletion takes the jobs the thread's agent started; a plain stop leaves them,
  // and so does a deletion with `jobs: "keep"` (DMN-1075).
  k.threads.onStopped((thread, how) => {
    const keep = how === "remove" && kept.delete(thread.id);
    if (how !== "stop" && !keep) void engine.killStartedBy(thread.id);
  });
  agentJobs.set(k, {
    running: (threadId) =>
      engine.startedBy(threadId).map((job) => ({
        id: job.id,
        workspaceId: job.workspaceId,
        trigger: "start",
        startedBy: { kind: "thread", threadId },
        command: job.log.state.job.command,
        startedAt: job.log.state.job.startedAt,
        status: "running",
      })),
    pending: (threadId) => engine.busy(threadId) || ends.unread(threadId) > 0,
    kill: (threadId) => engine.killStartedBy(threadId),
    keep: (threadId) => {
      kept.add(threadId);
    },
  });

  k.workspaces.extend((workspace) => {
    const jobs = declared.counts(workspace.id);
    return jobs === null ? {} : { jobs };
  });
  declared.onCounts((workspaceId) => {
    if (k.workspaces.get(workspaceId) !== undefined) k.workspaces.publish(workspaceId);
  });
  for (const workspace of k.workspaces.list()) {
    if (workspace.registry.jobs.length > 0) declared.apply(workspace.id, workspace.registry);
  }
  k.workspaces.onNotice((workspace, name, payload) => {
    if (name === WorkspaceNotices.registry) declared.apply(workspace.id, workspace.registry);
    else declared.hostNotice(workspace.id, name, payload);
  });
  k.workspaces.onHostExited((workspace) => declared.hostExited(workspace.id));
  k.workspaces.onRemoved((workspace) => {
    declared.removeWorkspace(workspace.id).catch((error: unknown) => {
      k.log(`jobs: cannot tear down the jobs of workspace ${workspace.name}: ${String(error)}`);
    });
  });
  // A service starts again with the daemon; another run would be cut.
  k.busy.add(() =>
    k.workspaces
      .list()
      .some(({ id }) =>
        declared.list(id).jobs.some(({ run }) => run?.status === "running" && run.trigger !== "service"),
      ),
  );
  // Shutdown waits for the killed processes to end (DMN-1121): a job ignoring SIGTERM gets its SIGKILL, and runs end
  // in the store before it closes.
  k.onStop(() => declared.close());

  k.topics.define("job", (id) => {
    if (id === undefined) throw new RpcFailure("bad_request", "unknown topic `job`");
    const log = engine.get(id)?.log ?? declared.storedLog(id);
    if (log === undefined) throw new RpcFailure("not_found", `job ${id} not found`);
    return log;
  });
  k.topics.define("jobs", (id) => {
    if (id === undefined) throw new RpcFailure("bad_request", "unknown topic `jobs`");
    return declared.log(id);
  });

  /** The job `ref` names: for an agent, an id or the name of one of its jobs; for anyone else, an id. */
  const jobOf = (ref: string, call: CallContext): Job =>
    call.principal.kind === "agent" ? engine.resolve(call.principal.threadId, ref) : engine.require(ref);

  k.methods.define("jobs.start", (raw, call): JobInfo => {
    const params = new Params("jobs.start", raw);
    const workspace = k.workspaces.require(params.string("workspaceId"));
    const replaces = params.optionalString("replaces");
    // An agent's background tool names its call, whose run shows the job (PRT-351), the job, and the lines that
    // notify it.
    const toolCallId = params.optionalString("toolCallId");
    const startedBy = call.principal.kind === "agent" ? call.principal.threadId : undefined;
    const agent = startedBy ? k.threads.get(startedBy) : undefined;
    if (startedBy && (!agent || (agent.row.swarmId && (!agent.authorized || agent.row.workspaceId !== workspace.id))))
      throw new RpcFailure(
        "unauthorized",
        "A managed job needs a current turn in this workspace. No job started. Check the run.",
      );
    const name = params.optionalString("name")?.trim() || undefined;
    const notify = pattern(params, "notify");
    const info = engine.start({
      workspaceId: workspace.id,
      folder: agent?.permit?.directory ?? workspace.path,
      command: params.string("command"),
      ...(replaces === undefined ? {} : { replaces }),
      ...(startedBy === undefined ? {} : { startedBy }),
      ...(startedBy === undefined || toolCallId === undefined ? {} : { toolCallId }),
      ...(startedBy === undefined || name === undefined ? {} : { name }),
    });
    const job = engine.get(info.id);
    if (notify !== undefined && startedBy !== undefined && job !== undefined) {
      const knobs = workspace.settings().agents?.jobs;
      notices.watch(job, notify, {
        maxLines: knobs?.notifyMaxLines ?? DEFAULT_NOTIFY_MAX_LINES,
        windowMs: (knobs?.notifyWindowSeconds ?? DEFAULT_NOTIFY_WINDOW_SECONDS) * 1000,
        patternMs: knobs?.patternTimeoutMs ?? DEFAULT_PATTERN_TIMEOUT_MS,
      });
    }
    return info;
  });
  k.methods.define(AGENT_JOB_READY, (raw, call): Promise<JobReady> => {
    if (call.principal.kind !== "agent") {
      throw new RpcFailure("bad_request", `\`${AGENT_JOB_READY}\` is for thread hosts`);
    }
    const params = new Params(AGENT_JOB_READY, raw);
    const job = engine.resolve(call.principal.threadId, params.string("jobId"));
    const log = pattern(params, "log");
    const port = params.raw("port");
    if (port !== undefined && (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65_535)) {
      throw params.invalid("`port` must be an integer from 1 to 65535");
    }
    if (log === undefined && port === undefined) throw params.invalid("give `log` or `port`");
    const timeoutMs = params.raw("timeoutMs");
    if (timeoutMs !== undefined && (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs < 0)) {
      throw params.invalid("`timeoutMs` must be a non-negative number");
    }
    const knobs = k.workspaces.get(job.workspaceId)?.settings().agents?.jobs;
    const seconds = knobs?.readyTimeoutSeconds ?? DEFAULT_READY_TIMEOUT_SECONDS;
    return waitReady(engine, job, {
      log,
      port,
      host: params.optionalString("host"),
      timeoutMs: Math.min(timeoutMs ?? seconds * 1000, READY_MAX_MS),
      patternMs: knobs?.patternTimeoutMs ?? DEFAULT_PATTERN_TIMEOUT_MS,
    });
  });
  k.methods.define(AGENT_JOB_PROGRESS, (raw, call): string => {
    if (call.principal.kind !== "agent") {
      throw new RpcFailure("unauthorized", `\`${AGENT_JOB_PROGRESS}\` is for thread hosts`);
    }
    const params = new Params(AGENT_JOB_PROGRESS, raw);
    const id = params.string("id");
    const percent = params.raw("percent");
    if (
      percent !== undefined &&
      (typeof percent !== "number" || !Number.isFinite(percent) || percent < 0 || percent > 100)
    ) {
      throw params.invalid("`percent` must be a number from 0 to 100");
    }
    const etaSeconds = params.raw("etaSeconds");
    if (
      etaSeconds !== undefined &&
      (typeof etaSeconds !== "number" || !Number.isFinite(etaSeconds) || etaSeconds < 0)
    ) {
      throw params.invalid("`etaSeconds` must be a finite non-negative number of seconds");
    }
    const etaAt = etaSeconds === undefined ? undefined : clock.now() + etaSeconds * 1000;
    if (etaAt !== undefined && !Number.isFinite(etaAt)) throw params.invalid("`etaSeconds` is too large");
    const note = params.has("note") ? params.string("note") : undefined;
    // At most two UTF-16 code units per code point; don't expand a large input just to count it.
    if (note !== undefined && (note.length > 2 * PROGRESS_NOTE_CHARS || [...note].length > PROGRESS_NOTE_CHARS)) {
      throw params.invalid(`\`note\` must be at most ${PROGRESS_NOTE_CHARS} characters`);
    }
    const progress: JobProgress = {
      ...(percent === undefined ? {} : { percent }),
      ...(etaAt === undefined ? {} : { etaAt }),
      ...(note === undefined ? {} : { note }),
    };
    return engine.reportProgress(
      call.principal.threadId,
      id,
      Object.keys(progress).length === 0 ? undefined : progress,
    );
  });
  k.methods.define(AGENT_JOBS, (_raw, call): AgentJobIds => {
    if (call.principal.kind !== "agent") throw new RpcFailure("bad_request", `\`${AGENT_JOBS}\` is for thread hosts`);
    return { jobIds: engine.startedBy(call.principal.threadId).map((job) => job.id) };
  });
  k.methods.define("jobs.kill", async (raw, call) => {
    const ref = new Params("jobs.kill", raw).string("jobId");
    if (await declared.kill(ref)) return {};
    engine.kill(jobOf(ref, call).id);
    return {};
  });
  k.methods.define("jobs.output", (raw, call): JobOutput => {
    const params = new Params("jobs.output", raw);
    const maxChars = params.raw("maxChars") ?? OUTPUT_CHARS;
    if (typeof maxChars !== "number" || !Number.isInteger(maxChars) || maxChars < 0) {
      throw params.invalid("`maxChars` must be a non-negative integer");
    }
    return backgroundJob(jobOf(params.string("jobId"), call), maxChars);
  });
  k.methods.define("jobs.list", (raw): JobsState => declared.list(new Params("jobs.list", raw).string("workspaceId")));
  k.methods.define("jobs.runs", (raw): JobRuns => {
    const params = new Params("jobs.runs", raw);
    const limit = params.raw("limit");
    if (limit !== undefined && limit !== null && (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1)) {
      throw params.invalid("`limit` must be a positive integer");
    }
    return declared.runs(
      params.string("workspaceId"),
      params.string("job"),
      params.optionalString("before"),
      typeof limit === "number" ? limit : undefined,
    );
  });
  k.methods.define("jobs.run", (raw, call): Promise<RunInfo> => {
    const params = new Params("jobs.run", raw);
    return declared.run(params.string("workspaceId"), params.string("job"), starter(call));
  });
  k.methods.define("jobs.enable", (raw): JobView => {
    const params = new Params("jobs.enable", raw);
    const enabled = params.raw("enabled");
    if (typeof enabled !== "boolean") throw params.invalid("`enabled` must be a boolean");
    return declared.enable(params.string("workspaceId"), params.string("name"), enabled);
  });
}

/** Who started a run by hand (DMN-330). */
function starter(call: CallContext): CreatedBy {
  return call.principal.kind === "agent" ? { kind: "thread", threadId: call.principal.threadId } : { kind: "user" };
}

/**
 * The source of the regular expression of param `key`, if given; `bad_request` when it does not compile (compiling
 * takes no time whatever the pattern: matching it runs in a worker, `jobs/pattern.ts`).
 */
function pattern(params: Params, key: string): string | undefined {
  const source = params.optionalString(key);
  if (source === undefined) return undefined;
  try {
    new RegExp(source);
    return source;
  } catch (error) {
    throw params.invalid(`\`${key}\` is not a regular expression: ${error instanceof Error ? error.message : error}`);
  }
}
