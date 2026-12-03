/**
 * Background jobs of an agent (AGT-320..AGT-326): `job_start` runs a shell command as a kernel job owned by the
 * thread (`jobs.start`) and returns at once, its tool run showing the job (PRT-351); `job_wait` blocks until one of
 * the awaited jobs ends; `job_output` reads one; `job_kill` stops one. A job that ends while nothing waits for it
 * wakes the session that started it: its result comes as a custom message (`omfp_job`) that starts a turn (AGT-324).
 * While that session's run streams, the result is held until the run settled (the ends held then come as one message),
 * so a `job_wait` of the run takes it instead and the session never reads it twice (AGT-327).
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { JobOutput, JobOutputParams } from "@omfp/protocol";
import { Type } from "typebox";
import {
  AGENT_JOBS,
  type AgentJobIds,
  BACKGROUND_ENDED,
  type BackgroundEnded,
  RESULT_CHARS,
} from "../../features/jobs/contract.ts";
import type { ThreadFeature, ThreadHostContext } from "../feature.ts";
import { holdSession } from "./subagents/contract.ts";

/** The custom message type of a job's result that wakes the agent. */
export const JOB_MESSAGE = "omfp_job";
/** `job_wait`'s default and longest wait. */
const WAIT_DEFAULT_MS = 300_000;
const WAIT_MAX_MS = 3_600_000;

/** A job this host's agent started, as far as the host knows. */
interface Tracked {
  command: string;
  name: string | undefined;
  /** Its end, once heard. */
  ended: JobOutput | undefined;
  /** Its end reached the agent (a `job_wait` result or a wake-up message). */
  reported: boolean;
  /** The session that started it (the thread's own, or one of its subagents'), which its end wakes. */
  pi: ExtensionAPI;
  /** Resolved once its end was reported and the run that read it settled: a subagent waits for it (AGT-393). */
  read: { promise: Promise<void>; resolve(): void };
}

/** One thread host's background jobs, its subagents' included. */
class Background {
  /** The thread's own session: it hears the ends of jobs it does not track. */
  pi: ExtensionAPI | undefined;
  readonly jobs = new Map<string, Tracked>();
  /** The pending `job_wait` calls: the ids each waits for, and how to wake it. */
  readonly waiters = new Set<{ ids: ReadonlySet<string>; wake: () => void }>();
  /** The sessions whose run streams: an end for them waits until it settled. */
  readonly busy = new Set<ExtensionAPI>();

  constructor(readonly host: ThreadHostContext) {}

  /** A job ended: the waiters for it hear it, else its session gets it as a message (once its run settled). */
  ended(job: BackgroundEnded): void {
    // A job this host did not start (an earlier host of the thread did) belongs to the thread's own session.
    const tracked = this.track(job.jobId, job.command, this.pi);
    if (tracked === undefined) return;
    tracked.ended = job;
    const waiters = [...this.waiters].filter((waiter) => waiter.ids.has(job.jobId));
    if (waiters.length > 0) {
      for (const waiter of waiters) waiter.wake();
      return;
    }
    if (!tracked.reported && !this.busy.has(tracked.pi)) this.flush(tracked.pi);
  }

  /** The tracking of job `jobId`, a new one for `pi` when this host did not track it; none without a session. */
  track(jobId: string, command: string, pi: ExtensionAPI | undefined): Tracked | undefined {
    const known = this.jobs.get(jobId);
    if (known !== undefined || pi === undefined) return known;
    const tracked = this.#tracked(command, undefined, pi);
    this.jobs.set(jobId, tracked);
    return tracked;
  }

  /** A new tracking: until its end was read, the session of `pi` has work coming (`holdSession`). */
  #tracked(command: string, name: string | undefined, pi: ExtensionAPI): Tracked {
    const tracked: Tracked = { command, name, ended: undefined, reported: false, pi, read: Promise.withResolvers() };
    holdSession(pi, tracked.read.promise);
    return tracked;
  }

  /** Starts tracking job `jobId`, started by the session of `pi`. */
  started(jobId: string, command: string, name: string | undefined, pi: ExtensionAPI): void {
    this.jobs.set(jobId, this.#tracked(command, name, pi));
  }

  /** The run of `pi` settled: the ends it read are done with, then the ends held for it are delivered. */
  settled(pi: ExtensionAPI): void {
    this.busy.delete(pi);
    for (const tracked of this.jobs.values()) if (tracked.pi === pi && tracked.reported) tracked.read.resolve();
    this.flush(pi);
  }

  /** Sends `pi` the ends of its jobs not reported yet, as one message. */
  flush(pi: ExtensionAPI): void {
    const ends = [...this.jobs.values()].flatMap((tracked) => {
      if (tracked.pi !== pi || tracked.reported || tracked.ended === undefined) return [];
      tracked.reported = true;
      return [{ job: tracked.ended, name: tracked.name }];
    });
    this.#send(pi, ends);
  }

  #send(pi: ExtensionAPI | undefined, ends: readonly { job: JobOutput; name: string | undefined }[]): void {
    const [first] = ends;
    if (first === undefined) return;
    // pi reports a failed delivery itself (the session going away): the agent reads the job with `job_output`.
    pi?.sendMessage(
      {
        customType: JOB_MESSAGE,
        content: [{ type: "text", text: ends.map(({ job, name }) => describe(job, name)).join("\n\n") }],
        display: true,
        details: ends.length === 1 ? first.job : { jobs: ends.map(({ job }) => job) },
      },
      { triggerTurn: true, deliverAs: "followUp" },
    );
  }

  async read(jobId: string, maxChars?: number): Promise<JobOutput> {
    const params: JobOutputParams = maxChars === undefined ? { jobId } : { jobId, maxChars };
    return (await this.host.callKernel("jobs.output", params)) as JobOutput;
  }

  /**
   * The jobs `pi` waits for without naming them: its own whose end it has not read yet, and for the thread's own
   * session the thread's running jobs the kernel knows (those of an earlier host of the thread included).
   */
  async awaited(pi: ExtensionAPI): Promise<string[]> {
    // A kernel without the method (a test's fake) knows no more than this host.
    const known = pi === this.pi ? await this.host.callKernel(AGENT_JOBS, {}).catch(() => null) : null;
    // After the kernel's answer: an end it no longer lists had its notice come first on the same port, so it is
    // tracked by now.
    const own = [...this.jobs].filter(([, job]) => job.pi === pi && !job.reported).map(([id]) => id);
    const others = ((known as AgentJobIds | null)?.jobIds ?? []).filter((id) => !this.jobs.has(id));
    return [...own, ...others];
  }
}

/** By endpoint: a thread's subagents have host contexts of their own on it, and the kernel's notices of job ends
 * come to the thread host's handler. */
const hosts = new WeakMap<ThreadHostContext["endpoint"], Background>();

function backgroundOf(host: ThreadHostContext): Background {
  let background = hosts.get(host.endpoint);
  if (background === undefined) {
    background = new Background(host);
    hosts.set(host.endpoint, background);
  }
  return background;
}

/** The text an agent reads of a job. */
function describe(job: JobOutput, name: string | undefined): string {
  const label = name === undefined ? job.jobId : `${job.jobId} (${name})`;
  const how =
    job.state === "running"
      ? "is running"
      : job.state === "cancelled"
        ? "was killed"
        : job.signal !== null
          ? `ended by signal ${job.signal}`
          : `exited with code ${job.exitCode ?? "?"}`;
  const head = `Background job ${label} ${how}: ${job.command}`;
  const omitted = job.omittedLines > 0 ? `\n[${job.omittedLines} earlier line(s) omitted; job_output reads more]` : "";
  const output = job.output === "" ? "\n(no output)" : `${omitted}\n${job.output}`;
  return head + output;
}

function text(value: string) {
  return { content: [{ type: "text" as const, text: value }], details: {} };
}

function failure(error: unknown) {
  return { ...text(error instanceof Error ? error.message : String(error)), isError: true };
}

const startParameters = Type.Object({
  command: Type.String({ description: "Shell command, run as `sh -c` in the workspace folder." }),
  name: Type.Optional(Type.String({ description: "Short label for the job." })),
});

const waitParameters = Type.Object({
  ids: Type.Optional(Type.Array(Type.String(), { description: "Job ids; default: every job of yours still running." })),
  timeoutMs: Type.Optional(Type.Integer({ minimum: 0, description: `Default ${WAIT_DEFAULT_MS}.` })),
});

const idParameters = Type.Object({ id: Type.String({ description: "The job id `job_start` returned." }) });

function installTools(pi: ExtensionAPI, background: Background): void {
  const host = background.host;
  pi.registerTool({
    name: "job_start",
    label: "Background job",
    description:
      "Starts a shell command in the background (`sh -c`, workspace folder) and returns its job id at once. When it " +
      "ends you get its result as a message, even if idle. Use for long builds, tests, servers.",
    parameters: startParameters,
    async execute(toolCallId, params) {
      try {
        const job = (await host.callKernel("jobs.start", {
          workspaceId: host.init.workspaceId,
          command: params.command,
          toolCallId,
        })) as { id: string };
        background.started(job.id, params.command, params.name, pi);
        return {
          content: [{ type: "text", text: `Started background job ${job.id}. Its result will arrive as a message.` }],
          details: { async: { state: "running", jobId: job.id } },
        };
      } catch (error) {
        return failure(error);
      }
    },
  });
  pi.registerTool({
    name: "job_wait",
    label: "Wait for jobs",
    description:
      "Blocks until one of the given background jobs ends (default: any of yours still running) or the timeout; " +
      "returns the ended ones' results and lists those still running.",
    parameters: waitParameters,
    async execute(_toolCallId, params, signal) {
      try {
        const ids = params.ids ?? (await background.awaited(pi));
        if (ids.length === 0) return text("No background job of yours is running.");
        const timeoutMs = Math.min(params.timeoutMs ?? WAIT_DEFAULT_MS, WAIT_MAX_MS);
        const { promise: woken, resolve: wake } = Promise.withResolvers<void>();
        const waiter = { ids: new Set(ids), wake };
        background.waiters.add(waiter);
        const timer = setTimeout(wake, timeoutMs);
        // An abort that came while the kernel was asked for the jobs fired before this listener: it ends the wait too.
        const abort = () => wake();
        signal?.addEventListener("abort", abort, { once: true });
        if (signal?.aborted === true) wake();
        try {
          // Ends heard before this call, or missed (a restarted host), are the kernel's to tell.
          const now = await Promise.all(ids.map((id) => background.read(id, RESULT_CHARS)));
          if (now.every((job) => job.state === "running")) await woken;
        } finally {
          clearTimeout(timer);
          background.waiters.delete(waiter);
          signal?.removeEventListener("abort", abort);
        }
        const jobs = await Promise.all(ids.map((id) => background.read(id, RESULT_CHARS)));
        const ended = jobs.filter((job) => job.state !== "running");
        const running = jobs.filter((job) => job.state === "running");
        for (const job of ended) {
          // Tracked from now on if it was not, so a notice of its end coming later does not report it again.
          const tracked = background.track(job.jobId, job.command, pi);
          if (tracked !== undefined) tracked.reported = true;
        }
        const parts = ended.map((job) => describe(job, background.jobs.get(job.jobId)?.name));
        if (running.length > 0) parts.push(`Still running: ${running.map((job) => job.jobId).join(", ")}.`);
        if (signal?.aborted === true) parts.unshift("Wait aborted.");
        else if (ended.length === 0) parts.unshift(`Timed out after ${timeoutMs} ms.`);
        // The ended jobs' ends, also for a `job_start` card rebuilt from the transcript after a reload (AGT-389).
        return { ...text(parts.join("\n\n")), details: { jobs: ended } };
      } catch (error) {
        return failure(error);
      }
    },
  });
  pi.registerTool({
    name: "job_output",
    label: "Job output",
    description: "Reads a background job's state and its newest output.",
    parameters: idParameters,
    async execute(_toolCallId, params) {
      try {
        const job = await background.read(params.id);
        return text(describe(job, background.jobs.get(job.jobId)?.name));
      } catch (error) {
        return failure(error);
      }
    },
  });
  pi.registerTool({
    name: "job_kill",
    label: "Kill job",
    description: "Stops a background job (SIGTERM to its process group, SIGKILL 2 s later).",
    parameters: idParameters,
    async execute(_toolCallId, params) {
      try {
        await host.callKernel("jobs.kill", { jobId: params.id });
        return text(`Sent SIGTERM to job ${params.id}.`);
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
    // The thread's session installs first; its subagents' sessions come later.
    background.pi ??= pi;
    installTools(pi, background);
    pi.on("agent_start", () => {
      background.busy.add(pi);
    });
    pi.on("agent_settled", () => background.settled(pi));
  },
  attach(host) {
    const background = backgroundOf(host);
    host.endpoint.handle(BACKGROUND_ENDED, (payload) => {
      background.ended(payload as BackgroundEnded);
      return null;
    });
  },
};
