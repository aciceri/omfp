/**
 * Background jobs of an agent (AGT-320..AGT-327, AGT-460..AGT-463): `job_start` runs a shell command as a kernel job
 * owned by the thread (`jobs.start`) and returns at once, its tool run showing the job (PRT-351) — or, with `ready`,
 * once the job is ready (`jobs.agent_ready`): a matching line or a port accepting; one that ends or times out first is
 * a failed call carrying its end (killed, on a timeout). `job_progress` replaces its progress report while it runs.
 * `job_wait` blocks until one of the awaited jobs ends. The agent
 * reads or kills one by id or name with `jobs.output` / `jobs.kill` through `omfp_call`, or reads it with
 * `read job://<id-or-name>`. A job that ends while nothing waits for it wakes the session that started it: its result
 * comes as a custom message (`omfp_job`) that starts a turn (AGT-324). While that session's run streams, the result is
 * held until the run settled (the ends held then come as one message), so a `job_wait` of the run takes it instead and
 * the session never reads it twice (AGT-327). Lines matching a job's `notify` come as `omfp_job` messages too, at once:
 * they steer a run that streams and start a turn otherwise.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { JobOutput, JobOutputParams } from "@omfp/protocol";
import { Type } from "typebox";
import { MODEL_APPLIED_NOTICE } from "../../agent/model-choice.ts";
import { Jobs } from "../../agent/operations.ts";
import { serve } from "../../capability.ts";
import {
  AGENT_JOB_PROGRESS,
  AGENT_JOB_READY,
  AGENT_JOBS,
  type AgentJobIds,
  type BackgroundEnded,
  type BackgroundNotice,
  JOB_MESSAGE,
  JOB_PROGRESS_TOOL,
  JOB_WAIT_TOOL,
  type JobReady,
  type JobReadyParams,
  PROGRESS_NOTE_CHARS,
  RESULT_CHARS,
} from "../../features/jobs/contract.ts";
import type { ThreadFeature, ThreadHostContext } from "../feature.ts";
import { isModelBlocked, requireUsableModel } from "./models.ts";

/** `job_wait`'s default and longest wait. */
const WAIT_DEFAULT_MS = 300_000;
const WAIT_MAX_MS = 3_600_000;
/** How long `job_start` waits for the end of a job it killed because it was not ready. */
const KILLED_WAIT_MS = 5_000;

/** A job this host's agent started, as far as the host knows. */
interface Tracked {
  /** Its end, once heard. */
  ended: JobOutput | undefined;
  /** Its end reached the agent (a `job_wait` or `job_start` result, or a wake-up message). */
  reported: boolean;
}

/** One thread host's background jobs. */
class Background {
  /** The thread's session, which the ends of its jobs wake. */
  pi: ExtensionAPI | undefined;
  readonly jobs = new Map<string, Tracked>();
  /** The pending waits: the ids each waits for, and how to wake it. */
  readonly waiters = new Set<{ ids: ReadonlySet<string>; wake: () => void }>();
  /** The session's run streams: an end waits until it settled. */
  busy = false;
  /** A host started without its saved model: hold job ends until the replacement is committed by the kernel. */
  awaitingModelCommit = false;

  constructor(readonly host: ThreadHostContext) {}

  /** A job ended: the waiters for it hear it, else the session gets it as a message (once its run settled). */
  ended(job: BackgroundEnded): void {
    // A job this host did not start (an earlier host of the thread did) is tracked from its end on.
    const tracked = this.track(job.jobId);
    tracked.ended = job;
    const waiters = [...this.waiters].filter((waiter) => waiter.ids.has(job.jobId));
    if (waiters.length > 0) {
      for (const waiter of waiters) waiter.wake();
      return;
    }
    if (!tracked.reported && !this.busy) this.flush();
  }

  /**
   * Lines of a running job matched its `notify`: they reach the session at once, steering a run that streams. The last
   * notice says why no more come: too many lines, or a pattern too slow on a line.
   */
  notice(notice: BackgroundNotice): void {
    const label = notice.name === undefined ? notice.jobId : `${notice.jobId} (${notice.name})`;
    const why =
      notice.slowMs !== undefined
        ? `Matching notify took over ${notice.slowMs} ms on one line, so it was given up`
        : "Too many lines matched";
    const stopped = notice.stopped
      ? `[${why}: no more notices for this job. Read it with read job://${notice.jobId}.]`
      : "";
    const text =
      notice.lines.length === 0
        ? `Background job ${label}: ${stopped}`
        : `Background job ${label} printed:\n${notice.lines.join("\n")}${stopped === "" ? "" : `\n${stopped}`}`;
    this.pi?.sendMessage(
      {
        customType: JOB_MESSAGE,
        content: [{ type: "text", text }],
        display: true,
        details: { notice },
      },
      this.host.isStopping?.() === true ? { triggerTurn: false } : { triggerTurn: true, deliverAs: "steer" },
    );
  }

  /** The tracking of job `jobId`, a new one when this host did not track it. */
  track(jobId: string): Tracked {
    const known = this.jobs.get(jobId);
    if (known !== undefined) return known;
    const tracked: Tracked = { ended: undefined, reported: false };
    this.jobs.set(jobId, tracked);
    return tracked;
  }

  /** The session's run settled: the ends held for it are delivered, without starting a turn when aborted (DMN-2145). */
  settled(aborted = false): void {
    this.busy = false;
    this.flush(!aborted && this.host.isStopping?.() !== true);
  }

  /** Sends unread job ends as one message once idle with a usable model (DMN-1694, DMN-1699). */
  flush(triggerTurn = this.host.isStopping?.() !== true): void {
    if (this.busy || this.awaitingModelCommit || isModelBlocked(this.host)) return;
    const ends = [...this.jobs.values()].flatMap((tracked) => {
      if (tracked.reported || tracked.ended === undefined) return [];
      tracked.reported = true;
      return [tracked.ended];
    });
    const [first] = ends;
    if (first === undefined) return;
    // pi reports a failed delivery itself (the session going away): the agent reads the job with `jobs.output`.
    // When settling from an abort or while stopping, record the finished jobs without triggering a new turn so
    // `session.abort()` settles idle immediately and returns withdrawn drafts instead of hanging on a fresh turn.
    this.pi?.sendMessage(
      {
        customType: JOB_MESSAGE,
        content: [{ type: "text", text: ends.map(describe).join("\n\n") }],
        display: true,
        details: ends.length === 1 ? first : { jobs: ends },
      },
      triggerTurn ? { triggerTurn: true, deliverAs: "followUp" } : { triggerTurn: false },
    );
  }

  /** Job `ref` (an id or a name of the thread's jobs) as it is now. */
  async read(ref: string, maxChars?: number): Promise<JobOutput> {
    const params: JobOutputParams = maxChars === undefined ? { jobId: ref } : { jobId: ref, maxChars };
    return (await this.host.callKernel("jobs.output", params)) as JobOutput;
  }

  /**
   * The jobs the session waits for without naming them: those whose end it has not read yet, and the thread's running
   * jobs the kernel knows (those of an earlier host of the thread included).
   */
  async awaited(): Promise<string[]> {
    // A kernel without the method (a test's fake) knows no more than this host.
    const known = await this.host.callKernel(AGENT_JOBS, {}).catch(() => null);
    // After the kernel's answer: an end it no longer lists had its notice come first on the same port, so it is
    // tracked by now.
    const own = [...this.jobs].filter(([, job]) => !job.reported).map(([id]) => id);
    const others = ((known as AgentJobIds | null)?.jobIds ?? []).filter((id) => !this.jobs.has(id));
    return [...own, ...others];
  }

  /**
   * Waits until one of jobs `ids` ended, `timeoutMs` passed or `signal` aborted, and answers each job as it is then;
   * the ended ones count as reported.
   */
  async waitFor(ids: readonly string[], timeoutMs: number, signal: AbortSignal | undefined): Promise<JobOutput[]> {
    const { promise: woken, resolve: wake } = Promise.withResolvers<void>();
    const waiter = { ids: new Set(ids), wake };
    this.waiters.add(waiter);
    const timer = setTimeout(wake, timeoutMs);
    const abort = () => wake();
    // An abort that came while the kernel was asked for the jobs fired before this listener: it ends the wait too.
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted === true) wake();
    try {
      // Ends heard before this call, or missed (a restarted host), are the kernel's to tell.
      const now = await Promise.all(ids.map((id) => this.read(id, RESULT_CHARS)));
      if (now.every((job) => job.state === "running")) await woken;
    } finally {
      clearTimeout(timer);
      this.waiters.delete(waiter);
      signal?.removeEventListener("abort", abort);
    }
    const jobs = await Promise.all(ids.map((id) => this.read(id, RESULT_CHARS)));
    // Tracked from now on if it was not, so a notice of its end coming later does not report it again.
    for (const job of jobs) if (job.state !== "running") this.track(job.jobId).reported = true;
    return jobs;
  }
}

const hosts = new WeakMap<ThreadHostContext, Background>();

function backgroundOf(host: ThreadHostContext): Background {
  let background = hosts.get(host);
  if (background === undefined) {
    background = new Background(host);
    hosts.set(host, background);
  }
  return background;
}

/** A job's id, with its name when it has one. */
function label(job: JobOutput): string {
  return job.name == null ? job.jobId : `${job.jobId} (${job.name})`;
}

/** The text an agent reads of a job. */
function describe(job: JobOutput): string {
  const how =
    job.state === "running"
      ? "is running"
      : job.state === "cancelled"
        ? "was killed"
        : job.signal !== null
          ? `ended by signal ${job.signal}`
          : `exited with code ${job.exitCode ?? "?"}`;
  const head = `Background job ${label(job)} ${how}: ${job.command}`;
  const omitted =
    job.omittedLines > 0 ? `\n[${job.omittedLines} earlier line(s) omitted; read job://${job.jobId} for more]` : "";
  const output = job.output === "" ? "\n(no output)" : `${omitted}\n${job.output}`;
  return head + output;
}

function text(value: string) {
  return { content: [{ type: "text" as const, text: value }], details: {} };
}

function failure(error: unknown) {
  return { ...text(error instanceof Error ? error.message : String(error)), isError: true };
}

/** `undefined` when `source` is not a regular expression, else why. */
function badPattern(key: string, source: string | undefined): string | undefined {
  if (source === undefined) return undefined;
  try {
    new RegExp(source);
    return undefined;
  } catch (error) {
    return `\`${key}\` is not a regular expression: ${error instanceof Error ? error.message : String(error)}`;
  }
}

const startParameters = Type.Object({
  command: Type.String({ description: "Shell command, run as `sh -c` in the workspace folder." }),
  name: Type.Optional(
    Type.String({
      description:
        "Short label, unique among your running jobs: job_progress, job_wait, jobs.kill, jobs.output and job:// take it.",
    }),
  ),
  notify: Type.Optional(
    Type.String({
      description:
        "Regex: each output line matching it reaches you as a message while the job runs (a flood stops them).",
    }),
  ),
  ready: Type.Optional(
    Type.Object(
      {
        log: Type.Optional(Type.String({ description: "Regex an output line matches once the job is ready." })),
        port: Type.Optional(
          Type.Integer({ minimum: 1, maximum: 65_535, description: "TCP port it accepts on once ready." }),
        ),
        host: Type.Optional(Type.String({ description: "Host of `port`; default 127.0.0.1 and ::1." })),
        timeout: Type.Optional(
          Type.Number({ minimum: 0, description: "Seconds to wait; default 30 (agents.jobs.readyTimeoutSeconds)." }),
        ),
      },
      {
        description:
          "Return once the job is ready (`log` or `port`, or both: the first wins). Not ready in time: it is killed " +
          "and the call fails with its output; ended before: the call fails with its output.",
      },
    ),
  ),
});

const progressParameters = Type.Object({
  id: Type.String({ description: "Id or name of a running job started by your thread." }),
  percent: Type.Optional(Type.Number({ minimum: 0, maximum: 100, description: "Estimated percent complete." })),
  etaSeconds: Type.Optional(Type.Number({ minimum: 0, description: "Estimated number of seconds remaining." })),
  note: Type.Optional(
    Type.String({
      maxLength: PROGRESS_NOTE_CHARS,
      description: `Short status note for the user, at most ${PROGRESS_NOTE_CHARS} characters.`,
    }),
  ),
});

const waitParameters = Type.Object({
  ids: Type.Optional(
    Type.Array(Type.String(), { description: "Job ids or names; default: every job of yours still running." }),
  ),
  timeoutMs: Type.Optional(Type.Integer({ minimum: 0, description: `Default ${WAIT_DEFAULT_MS}.` })),
});

function installTools(pi: ExtensionAPI, background: Background): void {
  const host = background.host;
  pi.registerTool({
    name: "job_start",
    label: "Background job",
    description:
      "Starts a shell command in the background (`sh -c`, workspace folder) and returns its job id at once (with " +
      "`ready`, once it is ready). When it ends you get its result as a message, even if idle. Use for long builds, " +
      "tests, servers. Read one with `read job://<id-or-name>`.",
    parameters: startParameters,
    async execute(toolCallId, params, signal) {
      const ready = params.ready;
      const invalid =
        badPattern("notify", params.notify) ??
        badPattern("ready.log", ready?.log) ??
        (ready !== undefined && ready.log === undefined && ready.port === undefined
          ? "`ready` needs `log` or `port`"
          : undefined);
      if (invalid !== undefined) return failure(invalid);
      try {
        const name = params.name?.trim() || undefined;
        const job = (await host.callKernel("jobs.start", {
          workspaceId: host.init.workspaceId,
          command: params.command,
          toolCallId,
          ...(name === undefined ? {} : { name }),
          ...(params.notify === undefined ? {} : { notify: params.notify }),
        })) as { id: string };
        background.track(job.id);
        const running = { async: { state: "running", jobId: job.id } };
        if (ready === undefined) {
          return {
            content: [{ type: "text", text: `Started background job ${job.id}. Its result will arrive as a message.` }],
            details: running,
          };
        }
        const asked: JobReadyParams = {
          jobId: job.id,
          ...(ready.log === undefined ? {} : { log: ready.log }),
          ...(ready.port === undefined ? {} : { port: ready.port }),
          ...(ready.host === undefined ? {} : { host: ready.host }),
          ...(ready.timeout === undefined ? {} : { timeoutMs: ready.timeout * 1000 }),
        };
        const { promise: aborted, resolve: abort } = Promise.withResolvers<undefined>();
        signal?.addEventListener("abort", () => abort(undefined), { once: true });
        if (signal?.aborted === true) abort(undefined);
        const answer = await Promise.race([host.callKernel(AGENT_JOB_READY, asked) as Promise<JobReady>, aborted]);
        const named = name === undefined ? job.id : `${job.id} (${name})`;
        if (answer === undefined) {
          return {
            content: [{ type: "text", text: `Started background job ${named}; stopped waiting for it to be ready.` }],
            details: running,
          };
        }
        if (answer.ready) {
          const how = answer.line === undefined ? `port ${answer.port} accepts` : `its output matched: ${answer.line}`;
          return {
            content: [
              {
                type: "text",
                text: `Background job ${named} is ready (${how}). It keeps running; its end will arrive as a message.`,
              },
            ],
            details: running,
          };
        }
        if (answer.reason === "slow") {
          const given = `its ready.log took over ${answer.slowMs} ms on one line of its output, so the wait gave it up`;
          return {
            content: [
              {
                type: "text",
                text: `Background job ${named}: ${given}. It keeps running; its end will arrive as a message.\n\n${describe(answer.job)}`,
              },
            ],
            details: running,
            isError: true,
          };
        }
        const seconds = (answer.waitedMs / 1000).toFixed(1);
        let end = answer.job;
        if (answer.reason === "timeout") {
          await host.callKernel("jobs.kill", { jobId: job.id });
          [end = answer.job] = await background.waitFor([job.id], KILLED_WAIT_MS, undefined);
        } else {
          background.track(job.id).reported = true;
        }
        const why =
          answer.reason === "timeout" ? `was not ready after ${seconds}s and was killed` : "ended before it was ready";
        return {
          content: [{ type: "text", text: `Background job ${named} ${why}.\n\n${describe(end)}` }],
          // The end, when it came, so it is not reported again (AGT-327) nor counted as unread.
          details: { async: { state: end.state, jobId: job.id }, jobs: end.state === "running" ? [] : [end] },
          isError: true,
        };
      } catch (error) {
        return failure(error);
      }
    },
  });
  pi.registerTool({
    name: JOB_PROGRESS_TOOL,
    label: "Report job progress",
    description:
      "Reports progress for a running background job started by your thread. Replaces the entire previous report; " +
      "omitted fields are removed. Pass only the id to clear the report.",
    parameters: progressParameters,
    async execute(_toolCallId, params) {
      try {
        const jobId = (await host.callKernel(AGENT_JOB_PROGRESS, params)) as string;
        return text(
          params.percent === undefined && params.etaSeconds === undefined && params.note === undefined
            ? `Cleared progress for background job ${jobId}.`
            : `Reported progress for background job ${jobId}.`,
        );
      } catch (error) {
        return failure(error);
      }
    },
  });
  pi.registerTool({
    name: JOB_WAIT_TOOL,
    label: "Wait for jobs",
    description:
      "Blocks until one of the given background jobs ends (default: any of yours still running) or the timeout; " +
      "returns the ended ones' results and lists those still running. Each end reaches you as a message anyway, " +
      "also after your turn ended: never call this just to keep your turn alive or to wait for ends (open todo " +
      "items included); end your turn instead. Call it only when your very next step needs that result and nothing " +
      "else can be done meanwhile.",
    parameters: waitParameters,
    async execute(_toolCallId, params, signal) {
      try {
        // Names become ids: the ends the host hears name their jobs by id.
        const ids =
          params.ids === undefined
            ? await background.awaited()
            : (await Promise.all(params.ids.map((ref) => background.read(ref, 0)))).map((job) => job.jobId);
        if (ids.length === 0) return text("No background job of yours is running.");
        const timeoutMs = Math.min(params.timeoutMs ?? WAIT_DEFAULT_MS, WAIT_MAX_MS);
        const jobs = await background.waitFor(ids, timeoutMs, signal);
        const ended = jobs.filter((job) => job.state !== "running");
        const running = jobs.filter((job) => job.state === "running");
        const parts = ended.map(describe);
        if (running.length > 0) parts.push(`Still running: ${running.map(label).join(", ")}.`);
        if (signal?.aborted === true) parts.unshift("Wait aborted.");
        else if (ended.length === 0) parts.unshift(`Timed out after ${timeoutMs} ms.`);
        // The ended jobs' ends, also for a `job_start` card rebuilt from the transcript after a reload (AGT-389).
        return { ...text(parts.join("\n\n")), details: { jobs: ended } };
      } catch (error) {
        return failure(error);
      }
    },
  });
}

export const backgroundFeature: ThreadFeature = {
  name: "background",
  extension(pi, host) {
    const background = backgroundOf(host);
    background.pi = pi;
    installTools(pi, background);
    pi.on("agent_start", () => {
      background.busy = true;
    });
    pi.on("agent_settled", (event) => background.settled(event.aborted));
  },
  attach(host) {
    const background = backgroundOf(host);
    background.awaitingModelCommit = isModelBlocked(host);
    host.endpoint.onNotice(MODEL_APPLIED_NOTICE, () => {
      if (isModelBlocked(host)) return;
      background.awaitingModelCommit = false;
      background.flush();
    });
    serve(host.endpoint, Jobs, {
      ended: (payload) => {
        background.ended(payload);
        return null;
      },
      notice: (payload) => {
        requireUsableModel(host);
        background.notice(payload);
        return null;
      },
    });
  },
};
