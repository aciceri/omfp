/**
 * Queue chips (UI-062, UI-1988): rendered only from the last `queue_update` (`ThreadState.queue`). Remove, promote and
 * double-tap edit mark a chip as pending; the chip itself changes only when the next `queue_update` arrives.
 */

import type { ImageContent, QueueState } from "@omfp/core";
import type { ThreadQueueSummary, ThreadSummary } from "@omfp/protocol";
import { isObject } from "../sdk/json.ts";
import type { Draft } from "../sdk/keys.ts";
import { restoreFailedPrompt } from "./composer.ts";

export type QueueOp = "remove" | "promote" | "edit";

export type QueueKind = "steering" | "follow-up";

/** A queue action sent and not yet answered. */
export interface PendingQueueOp {
  readonly threadId: string;
  readonly op: QueueOp;
  readonly message: string;
  readonly queue?: QueueKind;
}

export interface QueueChip {
  readonly queue: QueueKind;
  readonly text: string;
  /** An action on this text waits for the daemon. */
  readonly pending: QueueOp | undefined;
  /** Follow-ups can be promoted to steering. */
  readonly canPromote: boolean;
}

/** Maximum interval (ms) between two touch taps on a queue chip to edit it (UI-1988). */
export const DOUBLE_TAP_MS = 350;
/** Maximum distance (px) between two touch taps on a queue chip to count as a double tap (UI-1988). */
export const DOUBLE_TAP_SLOP_PX = 32;
/** Maximum finger travel (px) between pointer down and up for a tap (not a scroll/drag). */
export const TAP_MOVE_SLOP_PX = 12;
/** Show the compact summary/collapse bar above the queue list once this many items wait (UI-2116). */
export const QUEUE_SUMMARY_THRESHOLD = 4;

/** A recorded tap on a queue chip, scoped to the chip's message text so a shifted chip never pairs with an old tap. */
export interface TapPoint {
  readonly at: number;
  readonly x: number;
  readonly y: number;
  readonly text: string;
}

/** Steering chips, then follow-ups, each in queue order. */
export function queueChips(queue: QueueState, threadId: string, pending: readonly PendingQueueOp[]): QueueChip[] {
  const chip = (kind: QueueKind, text: string): QueueChip => ({
    queue: kind,
    text,
    pending: pending.find(
      (op) => op.threadId === threadId && op.message === text && (op.queue === undefined || op.queue === kind),
    )?.op,
    canPromote: kind === "follow-up",
  });
  return [
    ...queue.steering.map((text) => chip("steering", text)),
    ...queue.follow_up.map((text) => chip("follow-up", text)),
  ];
}

/** The pending list once the daemon answered `op` (whatever it answered). */
export function settleQueueOp(pending: readonly PendingQueueOp[], done: PendingQueueOp): PendingQueueOp[] {
  return pending.filter(
    (op) =>
      !(op.threadId === done.threadId && op.op === done.op && op.message === done.message && op.queue === done.queue),
  );
}

/** Whether the daemon applied a queue action: its `{ removed }` / `{ promoted }` answer (PRT, UI-062, UI-1988). */
export function queueOpApplied(op: QueueOp, result: unknown): boolean {
  return isObject(result) && result[op === "promote" ? "promoted" : "removed"] === true;
}

/** Images returned with a removed queued message (`{ removed: true, images? }`, DMN-2042, UI-1988). */
export function removedQueueImages(result: unknown): ImageContent[] {
  if (!isObject(result) || !Array.isArray(result.images)) {
    return [];
  }
  return result.images.filter(
    (image): image is ImageContent =>
      isObject(image) && image.type === "image" && typeof image.data === "string" && typeof image.mimeType === "string",
  );
}

/** Restores a removed queued message into the thread's draft ahead of any draft already typed (UI-1988). */
export function restoreEditedQueueDraft(draft: Draft, text: string, images: readonly ImageContent[]): Draft {
  return restoreFailedPrompt(draft, { text, images: [...images], pastes: [] });
}

/** Whether pointer down and up stayed within tap slop (not a drag or scroll). */
export function isTapGesture(
  down: { readonly x: number; readonly y: number },
  up: { readonly x: number; readonly y: number },
): boolean {
  return Math.hypot(up.x - down.x, up.y - down.y) <= TAP_MOVE_SLOP_PX;
}

/** Whether two taps on the same chip text fall within the double-tap time and distance window (UI-1988). */
export function isDoubleTap(previous: TapPoint | undefined, next: TapPoint): boolean {
  if (previous === undefined || previous.text !== next.text) {
    return false;
  }
  const dt = next.at - previous.at;
  if (dt < 0 || dt > DOUBLE_TAP_MS) {
    return false;
  }
  return Math.hypot(next.x - previous.x, next.y - previous.y) <= DOUBLE_TAP_SLOP_PX;
}

/** Total messages waiting in a thread's queue summary (PRT-746). */
export function queueDepth(queue: Pick<ThreadQueueSummary, "steering" | "followUp">): number {
  return queue.steering + queue.followUp;
}

/** Compact age of the oldest queued item (`15s`, `4m`, `2h`; UI-2116, UI-2117). */
export function formatQueueWait(oldestAt: number, now: number): string {
  const seconds = Math.max(0, Math.floor((now - oldestAt) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  return `${Math.floor(minutes / 60)}h`;
}

/** Breakdown of queued kinds, e.g. `2 steer, 6 follow-up` or `4 follow-up`. */
export function queueBreakdown(queue: Pick<ThreadQueueSummary, "steering" | "followUp">): string {
  const parts: string[] = [];
  if (queue.steering > 0) parts.push(`${queue.steering} steer`);
  if (queue.followUp > 0) parts.push(`${queue.followUp} follow-up`);
  return parts.join(", ");
}

/**
 * Non-archived threads with a non-empty queue, ranked so chats processing slower than arrivals (`lagging`) come first,
 * followed by deepest queue, largest net backlog (`enqueued - processed`), and longest-waiting head (UI-2117).
 */
export function backlogThreads(threads: readonly ThreadSummary[]): ThreadSummary[] {
  return threads
    .filter(
      (thread) =>
        (thread.archivedAt === undefined || thread.archivedAt === null) &&
        thread.queue !== undefined &&
        queueDepth(thread.queue) > 0,
    )
    .sort((a, b) => {
      const qa = a.queue;
      const qb = b.queue;
      if (qa === undefined || qb === undefined) return 0;
      return (
        Number(qb.lagging) - Number(qa.lagging) ||
        queueDepth(qb) - queueDepth(qa) ||
        qb.enqueued - qb.processed - (qa.enqueued - qa.processed) ||
        qa.oldestAt - qb.oldestAt ||
        (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
      );
    });
}

/** Non-archived threads whose queue is currently falling behind (`queue.lagging === true`, UI-2117). */
export function laggingThreads(threads: readonly ThreadSummary[]): ThreadSummary[] {
  return backlogThreads(threads).filter((thread) => thread.queue?.lagging === true);
}
