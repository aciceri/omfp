/**
 * Jobs (DMN-080, DMN-081, DMN-162, DMN-215, DMN-323..DMN-336, DMN-990..DMN-993, PRT-041, PRT-200..PRT-204, PRT-210,
 * PRT-350..PRT-354, AGT-320..AGT-325): shell commands the daemon runs for a workspace (`jobs.start`, transient runs,
 * `job/<id>`), the jobs a workspace declares in its registry (`ctx.jobs.define`: by hand, on a schedule or as a
 * service; a command, a prompt or code) with their runs in the store (`jobs/<id>`, `jobs.list`, `jobs.runs`,
 * `jobs.run`, `jobs.kill`, `jobs.enable`), the counts on each workspace (PRT-210), and the jobs agents start in the
 * background (`jobs.output`, their tool runs' updates, their ends told to the thread's host, listed on their thread's
 * summary), killed when their thread is stopped with `cascade` or deleted. The scheduler follows `DaemonOptions.clock`
 * (the wall clock by default).
 */

import type { CreatedBy, JobInfo, JobOutput, JobRuns, JobsState, JobView, RunInfo } from "@omfp/protocol";
import { type Registry, WorkspaceNotices } from "../contracts.ts";
import type { CallContext, KernelContext } from "../kernel/context.ts";
import { Params } from "../kernel/errors.ts";
import { RpcFailure } from "../rpc.ts";
import { backgroundJob, followAgentJobs } from "./jobs/agents.ts";
import { systemClock } from "./jobs/clock.ts";
import { AGENT_JOBS, type AgentJobIds, OUTPUT_CHARS } from "./jobs/contract.ts";
import { DeclaredJobs } from "./jobs/declared.ts";
import { JobEngine } from "./jobs/engine.ts";
import { listAgentJobs } from "./jobs/listed.ts";
import { RunStore } from "./jobs/store.ts";

/**
 * The background jobs agents started, for the features that close threads (`threads.archive`, `threads.delete`) and
 * that wait for a thread to be done (`subagents`).
 */
export interface AgentJobs {
  /** The running jobs the agent of `threadId` started, as runs (PRT-208). */
  running(threadId: string): RunInfo[];
  /** How many of its ended jobs have their end on its way to it: told to its host, not in its transcript yet. */
  unread(threadId: string): number;
  /** Kills them (SIGTERM, then SIGKILL), without waiting for their end. */
  kill(threadId: string): void;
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
  );
  const store = new RunStore(k.store);
  const interrupted = store.recover(clock.now());
  if (interrupted > 0) k.log(`jobs: ${interrupted} run(s) left running by the previous daemon are interrupted`);
  const declared = new DeclaredJobs({ k, engine, store, clock });
  const ends = followAgentJobs(k, engine);
  listAgentJobs(k, engine);
  /** Threads whose next removal keeps their agent's jobs. */
  const kept = new Set<string>();
  // DMN-162, AGT-325: a cascade stop or a deletion takes the jobs the thread's agent started; a plain stop leaves them,
  // and so does a deletion with `jobs: "keep"` (PRT-208).
  k.threads.onStopped((thread, how) => {
    const keep = how === "remove" && kept.delete(thread.id);
    if (how !== "stop" && !keep) engine.killStartedBy([thread.id]);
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
    unread: (threadId) => ends.unread(threadId),
    kill: (threadId) => engine.killStartedBy([threadId]),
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
    if (name === WorkspaceNotices.registry) declared.apply(workspace.id, payload as Registry);
    else declared.hostNotice(workspace.id, name, payload);
  });
  k.workspaces.onHostExited((workspace) => declared.hostExited(workspace.id));
  k.workspaces.onRemoved((workspace) => {
    declared.removeWorkspace(workspace.id).catch((error: unknown) => {
      k.log(`jobs: cannot tear down the jobs of workspace ${workspace.name}: ${String(error)}`);
    });
  });
  // Shutdown waits for the killed processes to end (DMN-005): a job ignoring SIGTERM gets its SIGKILL, and runs end
  // in the store before it closes.
  k.onStop(() => {
    declared.close();
    return engine.close();
  });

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

  k.methods.define("jobs.start", (raw, call): JobInfo => {
    const params = new Params("jobs.start", raw);
    const workspace = k.workspaces.require(params.string("workspaceId"));
    const replaces = params.optionalString("replaces");
    // An agent's background tool names its call, whose run shows the job (PRT-351).
    const toolCallId = params.optionalString("toolCallId");
    const startedBy = call.principal.kind === "agent" ? call.principal.threadId : undefined;
    return engine.start({
      workspaceId: workspace.id,
      folder: workspace.path,
      command: params.string("command"),
      ...(replaces === undefined ? {} : { replaces }),
      ...(startedBy === undefined ? {} : { startedBy }),
      ...(startedBy === undefined || toolCallId === undefined ? {} : { toolCallId }),
    });
  });
  k.methods.define(AGENT_JOBS, (_raw, call): AgentJobIds => {
    if (call.principal.kind !== "agent") throw new RpcFailure("bad_request", `\`${AGENT_JOBS}\` is for thread hosts`);
    return { jobIds: engine.startedBy(call.principal.threadId).map((job) => job.id) };
  });
  k.methods.define("jobs.kill", async (raw) => {
    const jobId = new Params("jobs.kill", raw).string("jobId");
    if (!(await declared.kill(jobId))) engine.kill(jobId);
    return {};
  });
  k.methods.define("jobs.output", (raw): JobOutput => {
    const params = new Params("jobs.output", raw);
    const maxChars = params.raw("maxChars") ?? OUTPUT_CHARS;
    if (typeof maxChars !== "number" || !Number.isInteger(maxChars) || maxChars < 0) {
      throw params.invalid("`maxChars` must be a non-negative integer");
    }
    return backgroundJob(engine.require(params.string("jobId")), maxChars);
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
  for (const method of ["jobs.define", "jobs.remove"]) {
    k.methods.define(method, () => {
      throw new RpcFailure(
        "bad_request",
        "jobs are declared in the workspace's .omfp/init.ts (ctx.jobs.define) or an eval; reload it to apply a change",
      );
    });
  }
}

/** Who started a run by hand (PRT-201). */
function starter(call: CallContext): CreatedBy {
  return call.principal.kind === "agent" ? { kind: "thread", threadId: call.principal.threadId } : { kind: "user" };
}
