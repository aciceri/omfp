/**
 * What the kernel watches in the output of the jobs agents start (AGT-460..AGT-463): readiness, for `job_start`'s
 * `ready` ({@link waitReady}: a line matching a pattern, or a TCP port accepting), and the lines matching `notify`, told
 * to the thread's host as they come ({@link JobNotices}), at most `maxLines` per `windowMs` (the workspace's
 * `agents.jobs` when the job started): past that the job's notices stop, its last one saying so.
 */

import type { KernelContext } from "../../kernel/context.ts";
import { backgroundJob } from "./agents.ts";
import { BACKGROUND_NOTICE, type BackgroundNotice, type JobReady, NOTICE_LINE_CHARS } from "./contract.ts";
import type { Job, JobEngine } from "./engine.ts";

/** How often a port is probed until it accepts. */
const PORT_POLL_MS = 100;
/** Matching lines coming within this long of each other make one notice. */
const NOTICE_BATCH_MS = 100;
/** Output a readiness failure carries. */
const READY_TAIL_CHARS = 2_000;

/** What makes a job ready. */
export interface ReadySpec {
  log: RegExp | undefined;
  port: number | undefined;
  /** Where `port` is probed; `127.0.0.1` and `::1` without. */
  host: string | undefined;
  timeoutMs: number;
}

/**
 * Resolves once `job` is ready: a line of it (one already out included) matches `spec.log`, or `spec.port` accepts a
 * TCP connection; else once it ended or `spec.timeoutMs` passed, with its newest output.
 */
export function waitReady(engine: JobEngine, job: Job, spec: ReadySpec): Promise<JobReady> {
  const pattern = spec.log;
  const seen = pattern === undefined ? undefined : job.log.state.lines.find((line) => pattern.test(line.text));
  if (seen !== undefined) return Promise.resolve({ ready: true, line: seen.text });
  const since = Date.now();
  const notReady = (reason: "timeout" | "ended"): JobReady => ({
    ready: false,
    reason,
    waitedMs: Date.now() - since,
    job: backgroundJob(job, READY_TAIL_CHARS),
  });
  if (job.finished) return Promise.resolve(notReady("ended"));
  const { promise, resolve } = Promise.withResolvers<JobReady>();
  let done = false;
  const stops: (() => void)[] = [];
  const finish = (answer: JobReady) => {
    if (done) return;
    done = true;
    for (const stop of stops) stop();
    resolve(answer);
  };
  if (pattern !== undefined) {
    stops.push(
      engine.onOutput((source, line) => {
        if (source === job && pattern.test(line.text)) finish({ ready: true, line: line.text });
      }),
    );
  }
  stops.push(
    engine.onEnded((source) => {
      if (source === job) finish(notReady("ended"));
    }),
  );
  const timer = setTimeout(() => finish(notReady("timeout")), spec.timeoutMs);
  stops.push(() => clearTimeout(timer));
  const port = spec.port;
  if (port !== undefined) {
    const hosts = spec.host === undefined ? ["127.0.0.1", "::1"] : [spec.host];
    void (async () => {
      while (!done) {
        const accepted = await Promise.all(hosts.map((host) => accepts(host, port)));
        if (accepted.includes(true)) finish({ ready: true, port });
        else await Bun.sleep(PORT_POLL_MS);
      }
    })();
  }
  return promise;
}

/** Whether `host:port` accepts a TCP connection (closed at once). */
function accepts(hostname: string, port: number): Promise<boolean> {
  return Bun.connect({
    hostname,
    port,
    socket: {
      open(socket) {
        socket.end();
      },
      data() {},
    },
  }).then(
    () => true,
    () => false,
  );
}

/** How many lines matching `notify` a job may have within how long before its notices stop. */
export interface NoticeLimits {
  maxLines: number;
  windowMs: number;
}

/** The `notify` of one job. */
interface Watch {
  readonly pattern: RegExp;
  readonly limits: NoticeLimits;
  /** When its recent matching lines came, oldest first. */
  readonly times: number[];
  /** Matching lines not told yet. */
  readonly pending: string[];
  timer: Timer | undefined;
}

/** The `notify` patterns of the jobs agents start, and the notices of their matching lines. */
export class JobNotices {
  readonly #watched = new Map<string, Watch>();

  constructor(
    private readonly k: KernelContext,
    engine: JobEngine,
  ) {
    engine.onOutput((job, line) => {
      const watch = this.#watched.get(job.id);
      if (watch === undefined || !watch.pattern.test(line.text)) return;
      const now = Date.now();
      while (watch.times.length > 0 && (watch.times[0] ?? 0) <= now - watch.limits.windowMs) watch.times.shift();
      watch.pending.push(
        line.text.length > NOTICE_LINE_CHARS ? `${line.text.slice(0, NOTICE_LINE_CHARS)}…` : line.text,
      );
      if (watch.times.length >= watch.limits.maxLines) {
        // One too many: what is pending goes now, with the word that no more will.
        this.#flush(job, watch, true);
        return;
      }
      watch.times.push(now);
      watch.timer ??= setTimeout(() => this.#flush(job, watch, false), NOTICE_BATCH_MS);
    });
    // Before the end is told (`followAgentJobs` listens later): the last lines come first.
    engine.onEnded((job) => {
      const watch = this.#watched.get(job.id);
      if (watch !== undefined) this.#flush(job, watch, false);
      this.#watched.delete(job.id);
    });
    k.onStop(() => {
      for (const watch of this.#watched.values()) clearTimeout(watch.timer);
      this.#watched.clear();
    });
  }

  /** Tells the host of `job`'s thread each line of `job` matching `pattern`, within `limits`. */
  watch(job: Job, pattern: RegExp, limits: NoticeLimits): void {
    if (!job.finished) this.#watched.set(job.id, { pattern, limits, times: [], pending: [], timer: undefined });
  }

  #flush(job: Job, watch: Watch, stopped: boolean): void {
    clearTimeout(watch.timer);
    watch.timer = undefined;
    if (stopped) this.#watched.delete(job.id);
    const lines = watch.pending.splice(0);
    if (lines.length === 0) return;
    const thread = job.startedBy === undefined ? undefined : this.k.threads.get(job.startedBy);
    // A thread whose host does not run is not started for a line: its agent reads the job when it asks.
    if (thread === undefined || thread.hostState !== "running") return;
    const notice: BackgroundNotice = {
      jobId: job.id,
      ...(job.name === undefined ? {} : { name: job.name }),
      command: job.log.state.job.command,
      lines,
      stopped,
    };
    thread.call(BACKGROUND_NOTICE, notice).catch((error: unknown) => {
      this.k.log(`thread ${thread.id}: cannot tell its agent lines of job ${job.id}: ${String(error)}`);
    });
  }
}
