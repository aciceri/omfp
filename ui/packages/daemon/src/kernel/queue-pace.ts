/**
 * Live queue depth and pacing per thread (DMN-2094, PRT-746): tracks queued `steering` and `followUp` messages,
 * rolling-window enqueue and dequeue counts, the oldest waiting item's enqueue timestamp, and whether the thread is
 * processing messages slower than they get enqueued (`lagging`). Queue removals, promotions, aborts and host exits are
 * excluded from enqueue/drain counts so edits (including Pi's clear-and-requeue cycle) never look like arrivals or
 * drains.
 */

import type { ThreadQueueSummary } from "@omfp/protocol";

/** Rolling pacing window length (5 minutes, DMN-2094). */
export const QUEUE_WINDOW_MS = 5 * 60_000;

interface WaitingItem {
  readonly text: string;
  readonly at: number;
}

interface PendingSnapshot {
  readonly steering: readonly string[];
  readonly followUp: readonly string[];
}

/** Rebuilds waiting items from `texts`, preserving each surviving text's earliest enqueue timestamp. */
function matchWaiting(
  previousSteering: readonly WaitingItem[],
  previousFollowUp: readonly WaitingItem[],
  nextSteering: readonly string[],
  nextFollowUp: readonly string[],
  now: number,
): { steering: WaitingItem[]; followUp: WaitingItem[] } {
  const byText = new Map<string, number[]>();
  const add = (item: WaitingItem) => {
    const list = byText.get(item.text);
    if (list === undefined) byText.set(item.text, [item.at]);
    else list.push(item.at);
  };
  for (const item of previousSteering) add(item);
  for (const item of previousFollowUp) add(item);
  const take = (text: string): WaitingItem => {
    const list = byText.get(text);
    const at = list?.shift();
    return { text, at: at ?? now };
  };
  return {
    steering: nextSteering.map(take),
    followUp: nextFollowUp.map(take),
  };
}

/** Removes timestamps older than `cutoff` from a non-decreasing array in place. */
function pruneBefore(timestamps: number[], cutoff: number): void {
  let drop = 0;
  while (drop < timestamps.length && (timestamps[drop] ?? Infinity) < cutoff) drop++;
  if (drop > 0) timestamps.splice(0, drop);
}

/** Whether a non-empty queue is processing messages slower than they arrive (DMN-2094). */
export function isQueueLagging(depth: number, enqueued: number, processed: number): boolean {
  if (depth <= 0) return false;
  return (enqueued > processed && (depth >= 3 || (depth >= 2 && processed > 0))) || (depth >= 3 && processed === 0);
}

/** Structural equality for `ThreadQueueSummary | undefined`, to skip redundant `thread_upserted` frames. */
export function sameQueueSummary(a: ThreadQueueSummary | undefined, b: ThreadQueueSummary | undefined): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  return (
    a.steering === b.steering &&
    a.followUp === b.followUp &&
    a.enqueued === b.enqueued &&
    a.processed === b.processed &&
    a.oldestAt === b.oldestAt &&
    a.since === b.since &&
    a.lagging === b.lagging
  );
}

/** Tracks one thread's live queue depth and arrival vs drain pace using the daemon's clock. */
export class QueueTracker {
  #steering: WaitingItem[] = [];
  #followUp: WaitingItem[] = [];
  readonly #enqueuedAt: number[] = [];
  readonly #processedAt: number[] = [];
  #edits = 0;
  #editDepthBefore = 0;
  #editRemoved = 0;
  #pending: PendingSnapshot | undefined;
  #stops = 0;

  constructor(private readonly now: () => number) {}

  /** Applies one `queue_update` snapshot. */
  observeQueue(steering: readonly string[], followUp: readonly string[]): void {
    const now = this.now();
    if (this.#stops > 0) {
      this.#applyItems(steering, followUp, now);
      return;
    }
    if (this.#edits > 0) {
      this.#pending = { steering: [...steering], followUp: [...followUp] };
      return;
    }
    const prev = this.#depth();
    this.#applyItems(steering, followUp, now);
    const next = this.#depth();
    this.#recordDelta(next - prev, now);
  }

  /**
   * Marks the start of a `thread.queue.remove` or `thread.queue.promote` call so intermediate clear-and-requeue churn
   * does not flicker the summary or inflate enqueue/drain counts. Call the returned callback in `finally` with
   * `removed = true` when a removal succeeded.
   */
  beginEdit(): (removed: boolean) => void {
    if (this.#edits === 0) {
      this.#editDepthBefore = this.#depth();
      this.#editRemoved = 0;
      this.#pending = undefined;
    }
    this.#edits++;
    let done = false;
    return (removed: boolean) => {
      if (done) return;
      done = true;
      if (removed) this.#editRemoved++;
      if (this.#edits === 0) return;
      this.#edits--;
      if (this.#edits > 0) return;
      const pending = this.#pending;
      this.#pending = undefined;
      if (pending === undefined) return;
      const now = this.now();
      this.#applyItems(pending.steering, pending.followUp, now);
      const expected = Math.max(0, this.#editDepthBefore - this.#editRemoved);
      this.#recordDelta(this.#depth() - expected, now);
    };
  }

  /** Marks an in-flight `thread.abort` (`stop`) so withdrawn queued items do not count as processed drains. */
  beginStop(): () => void {
    this.#stops++;
    let done = false;
    return () => {
      if (done) return;
      done = true;
      if (this.#stops > 0) this.#stops--;
    };
  }

  /** Resets queue state when the host stops, fails, or the conversation is released. */
  clear(): void {
    this.#steering = [];
    this.#followUp = [];
    this.#enqueuedAt.length = 0;
    this.#processedAt.length = 0;
    this.#edits = 0;
    this.#editDepthBefore = 0;
    this.#editRemoved = 0;
    this.#pending = undefined;
    this.#stops = 0;
  }

  /** Current summary, or `undefined` when the queue is empty. */
  summary(): ThreadQueueSummary | undefined {
    const depth = this.#depth();
    if (depth === 0) return undefined;
    const now = this.now();
    const cutoff = now - QUEUE_WINDOW_MS;
    pruneBefore(this.#enqueuedAt, cutoff);
    pruneBefore(this.#processedAt, cutoff);
    const enqueued = this.#enqueuedAt.length;
    const processed = this.#processedAt.length;
    let oldestAt = Infinity;
    for (const item of this.#steering) if (item.at < oldestAt) oldestAt = item.at;
    for (const item of this.#followUp) if (item.at < oldestAt) oldestAt = item.at;
    if (!Number.isFinite(oldestAt)) oldestAt = now;
    const since = Math.min(oldestAt, this.#enqueuedAt[0] ?? oldestAt, this.#processedAt[0] ?? oldestAt);
    return {
      steering: this.#steering.length,
      followUp: this.#followUp.length,
      enqueued,
      processed,
      oldestAt,
      since,
      lagging: isQueueLagging(depth, enqueued, processed),
    };
  }

  #depth(): number {
    return this.#steering.length + this.#followUp.length;
  }

  #applyItems(steering: readonly string[], followUp: readonly string[], now: number): void {
    const matched = matchWaiting(this.#steering, this.#followUp, steering, followUp, now);
    this.#steering = matched.steering;
    this.#followUp = matched.followUp;
  }

  #recordDelta(delta: number, now: number): void {
    const cutoff = now - QUEUE_WINDOW_MS;
    pruneBefore(this.#enqueuedAt, cutoff);
    pruneBefore(this.#processedAt, cutoff);
    if (delta > 0) {
      for (let i = 0; i < delta; i++) this.#enqueuedAt.push(now);
    } else if (delta < 0) {
      for (let i = 0; i < -delta; i++) this.#processedAt.push(now);
    }
  }
}
