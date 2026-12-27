/**
 * An agent's `notify` or `ready.log` pattern, matched against a job's output lines in a worker of its own (AGT-460,
 * AGT-462), so a pattern that backtracks without end never stalls the kernel: each line gets `deadlineMs` of the
 * worker's time (the workspace's `agents.jobs.patternTimeoutMs`), and a line taking longer ends the worker. The pattern
 * is then given up: that line, the lines waiting and every later one answer `"slow"`. So are they when more than
 * {@link MAX_BACKLOG} lines wait (it cannot keep up with the job's output). Lines are answered in the order sent.
 */

const WORKER = new URL("./pattern-worker.ts", import.meta.url);

/** Lines waiting for their answer beyond which a pattern is given up (a burst of output stays well under it). */
export const MAX_BACKLOG = 100_000;

/** Whether a line matched, or `"slow"`: the pattern was given up. */
export type LineMatch = boolean | "slow";

/** What the kernel sends the worker first: the pattern, and where the worker says what it is matching. */
export interface PatternSetup {
  readonly source: string;
  readonly deadlineMs: number;
  /** Bytes 0–7: when the line being matched started (epoch ms, float64); bytes 8–11: 1 while matching (int32). */
  readonly shared: SharedArrayBuffer;
}

export class LinePattern {
  readonly #worker: Worker;
  readonly #since: Float64Array;
  readonly #busy: Int32Array;
  /** The answers of the lines sent and not answered yet, oldest first. */
  readonly #waiting: ((match: LineMatch) => void)[] = [];
  #timer: Timer | undefined;
  #closed = false;
  #slow = false;

  constructor(
    source: string,
    readonly deadlineMs: number,
  ) {
    const shared = new SharedArrayBuffer(16);
    this.#since = new Float64Array(shared, 0, 1);
    this.#busy = new Int32Array(shared, 8, 1);
    this.#worker = new Worker(WORKER);
    // Never what keeps the daemon running (Bun's `Worker.unref`, which the DOM typings lack).
    (this.#worker as Worker & { unref(): void }).unref();
    this.#worker.onmessage = ({ data }: MessageEvent<LineMatch>) => {
      if (data === "slow") return this.#giveUp();
      this.#waiting.shift()?.(data);
      if (this.#waiting.length === 0) {
        clearTimeout(this.#timer);
        this.#timer = undefined;
      }
    };
    this.#worker.postMessage({ source, shared, deadlineMs } satisfies PatternSetup);
  }

  /** Whether `text` matches; `"slow"` once the pattern was given up. */
  test(text: string): Promise<LineMatch> {
    if (this.#slow) return Promise.resolve("slow");
    if (this.#closed) return Promise.resolve(false);
    if (this.#waiting.length >= MAX_BACKLOG) {
      this.#giveUp();
      return Promise.resolve("slow");
    }
    const { promise, resolve } = Promise.withResolvers<LineMatch>();
    this.#waiting.push(resolve);
    this.#worker.postMessage(text);
    this.#timer ??= setTimeout(() => this.#check(), this.deadlineMs);
    return promise;
  }

  /** Whether the pattern was given up. */
  get slow(): boolean {
    return this.#slow;
  }

  /** Ends the worker; the lines waiting answer `false`, unless the pattern was given up. */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#worker.onmessage = null;
    this.#worker.terminate();
    for (const resolve of this.#waiting.splice(0)) resolve(this.#slow ? "slow" : false);
  }

  /** Gives the pattern up when the worker has been matching one line for `deadlineMs`; else looks again later. */
  #check(): void {
    this.#timer = undefined;
    if (this.#waiting.length === 0) return;
    // Whichever line is being matched (the oldest waiting, or the next while the answer of the oldest is on its way).
    const elapsed = Atomics.load(this.#busy, 0) === 1 ? Date.now() - (this.#since[0] ?? 0) : 0;
    if (elapsed >= this.deadlineMs) {
      this.#giveUp();
      return;
    }
    this.#timer = setTimeout(() => this.#check(), this.deadlineMs - elapsed);
  }

  #giveUp(): void {
    this.#slow = true;
    this.close();
  }
}
