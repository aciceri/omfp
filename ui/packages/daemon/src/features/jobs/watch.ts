/**
 * What the kernel watches in the output of the jobs agents start (AGT-460..AGT-463): readiness, for `job_start`'s
 * `ready` ({@link waitReady}: a line matching a pattern, or a TCP port accepting), and the lines matching `notify`, told
 * to the thread's host as they come ({@link JobNotices}), at most `maxLines` per `windowMs` (the workspace's
 * `agents.jobs` when the job started): past that the job's notices stop, its last one saying so. The agent's patterns
 * run in workers ({@link LinePattern}): one taking longer than `patternMs` on a line is given up, the agent told once.
 */

import type { KernelContext } from "../../kernel/context.ts";
import { backgroundJob } from "./agents.ts";
import { BACKGROUND_NOTICE, type BackgroundNotice, type JobReady, NOTICE_LINE_CHARS } from "./contract.ts";
import type { Job, JobEngine } from "./engine.ts";
import { LinePattern } from "./pattern.ts";

/** How often a port is probed until it accepts. */
const PORT_POLL_MS = 100;
/** Matching lines coming within this long of each other make one notice. */
const NOTICE_BATCH_MS = 100;
/** Output a readiness failure carries. */
const READY_TAIL_CHARS = 2_000;

/** What makes a job ready. */
export interface ReadySpec {
  /** The source of the regular expression a line matches. */
  log: string | undefined;
  port: number | undefined;
  /** Where `port` is probed; `127.0.0.1` and `::1` without. */
  host: string | undefined;
  timeoutMs: number;
  /** How long `log` may take on one line before it is given up. */
  patternMs: number;
}

/**
 * Resolves once `job` is ready: a line of it (one already out included) matches `spec.log`, or `spec.port` accepts a
 * TCP connection; else once it ended or `spec.timeoutMs` passed, with its newest output, or once `spec.log` was given
 * up as too slow without a `spec.port` to wait for.
 */
export function waitReady(engine: JobEngine, job: Job, spec: ReadySpec): Promise<JobReady> {
  const since = Date.now();
  const notReady = (reason: "timeout" | "ended"): JobReady => ({
    ready: false,
    reason,
    waitedMs: Date.now() - since,
    job: backgroundJob(job, READY_TAIL_CHARS),
  });
  const { promise, resolve } = Promise.withResolvers<JobReady>();
  let done = false;
  const stops: (() => void)[] = [];
  const finish = (answer: JobReady) => {
    if (done) return;
    done = true;
    for (const stop of stops) stop();
    resolve(answer);
  };
  /** Settles once every line sent to the pattern is answered. */
  let matched = Promise.resolve();
  if (spec.log !== undefined) {
    const pattern = new LinePattern(spec.log, spec.patternMs);
    stops.push(() => pattern.close());
    const check = (text: string) => {
      matched = pattern.test(text).then((match) => {
        if (match === true) finish({ ready: true, line: text });
        // Given up: the port alone decides, else the wait ends saying so.
        else if (match === "slow" && spec.port === undefined) {
          finish({
            ready: false,
            reason: "slow",
            slowMs: spec.patternMs,
            waitedMs: Date.now() - since,
            job: backgroundJob(job, READY_TAIL_CHARS),
          });
        }
      });
    };
    for (const line of job.log.state.lines) check(line.text);
    stops.push(
      engine.onOutput((source, line) => {
        if (source === job) check(line.text);
      }),
    );
  }
  // An end comes after the lines before it are matched: a job may print its ready line and exit.
  const ended = () => void matched.then(() => finish(notReady("ended")));
  if (job.finished) {
    ended();
    return promise;
  }
  stops.push(
    engine.onEnded((source) => {
      if (source === job) ended();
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

/**
 * How many lines matching `notify` a job may have within how long before its notices stop, and how long the pattern
 * may take on one line.
 */
export interface NoticeLimits {
  maxLines: number;
  windowMs: number;
  patternMs: number;
}

/** The `notify` of one job. */
interface Watch {
  readonly pattern: LinePattern;
  readonly limits: NoticeLimits;
  /** When its recent matching lines came, oldest first. */
  readonly times: number[];
  /** Matching lines not told yet. */
  readonly pending: string[];
  timer: Timer | undefined;
  /** Settles once every line sent to the pattern is answered and handled. */
  matched: Promise<void>;
}

/** The `notify` patterns of the jobs agents start, and the notices of their matching lines. */
export class JobNotices {
  readonly #watched = new Map<string, Watch>();
  /** Jobs that ended with lines still being matched: settles once their last notice went. */
  readonly #ending = new Map<string, Promise<void>>();

  constructor(
    private readonly k: KernelContext,
    engine: JobEngine,
  ) {
    engine.onOutput((job, line) => {
      const watch = this.#watched.get(job.id);
      if (watch === undefined) return;
      watch.matched = watch.pattern.test(line.text).then((match) => {
        if (this.#watched.get(job.id) !== watch || match === false) return;
        if (match === "slow") {
          // Given up: what is pending goes now, with the word that no more will, and why.
          this.#flush(job, watch, true);
          return;
        }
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
    });
    // Before the end is told (`followAgentJobs` waits for `ended`): the last lines come first.
    engine.onEnded((job) => {
      const watch = this.#watched.get(job.id);
      if (watch === undefined) return;
      const last = watch.matched.then(() => {
        this.#ending.delete(job.id);
        if (this.#watched.get(job.id) === watch) this.#flush(job, watch, true, false);
      });
      this.#ending.set(job.id, last);
    });
    k.onStop(() => {
      for (const watch of this.#watched.values()) {
        clearTimeout(watch.timer);
        watch.pattern.close();
      }
      this.#watched.clear();
    });
  }

  /** Tells the host of `job`'s thread each line of `job` matching the regular expression `source`, within `limits`. */
  watch(job: Job, source: string, limits: NoticeLimits): void {
    if (job.finished) return;
    const pattern = new LinePattern(source, limits.patternMs);
    this.#watched.set(job.id, {
      pattern,
      limits,
      times: [],
      pending: [],
      timer: undefined,
      matched: Promise.resolve(),
    });
  }

  /** Settles once the last notice of `job`, which ended, went; `undefined` when it went already. */
  ended(job: Job): Promise<void> | undefined {
    return this.#ending.get(job.id);
  }

  /** Tells the pending lines; `last` forgets the watch, its notice saying so when `stopped`. */
  #flush(job: Job, watch: Watch, last: boolean, stopped = last): void {
    clearTimeout(watch.timer);
    watch.timer = undefined;
    if (last) {
      this.#watched.delete(job.id);
      watch.pattern.close();
    }
    const slow = stopped && watch.pattern.slow;
    const lines = watch.pending.splice(0);
    if (lines.length === 0 && !slow) return;
    const thread = job.startedBy === undefined ? undefined : this.k.threads.get(job.startedBy);
    // A thread whose host does not run is not started for a line: its agent reads the job when it asks.
    if (thread === undefined || thread.hostState !== "running") return;
    const notice: BackgroundNotice = {
      jobId: job.id,
      ...(job.name === undefined ? {} : { name: job.name }),
      command: job.log.state.job.command,
      lines,
      stopped,
      ...(slow ? { slowMs: watch.limits.patternMs } : {}),
    };
    thread.call(BACKGROUND_NOTICE, notice).catch((error: unknown) => {
      this.k.log(`thread ${thread.id}: cannot tell its agent lines of job ${job.id}: ${String(error)}`);
    });
  }
}
