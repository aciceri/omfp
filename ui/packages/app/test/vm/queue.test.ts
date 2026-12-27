import { describe, expect, test } from "bun:test";
import { EMPTY_DRAFT } from "../../src/sdk/keys.ts";
import {
  backlogThreads,
  DOUBLE_TAP_MS,
  DOUBLE_TAP_SLOP_PX,
  formatQueueWait,
  isDoubleTap,
  isTapGesture,
  laggingThreads,
  type PendingQueueOp,
  queueBreakdown,
  queueChips,
  queueDepth,
  queueOpApplied,
  removedQueueImages,
  restoreEditedQueueDraft,
  settleQueueOp,
  TAP_MOVE_SLOP_PX,
} from "../../src/vm/queue.ts";
import { thread } from "../support/fixtures.ts";
import { fixture, fixturePrefix } from "../widgets/chat/fixtures.ts";

describe("queue chips", () => {
  // spec: UI-062
  test("chips follow the last queue_update and show pending actions", () => {
    const queued = fixturePrefix("follow_up_then_abort", 7);
    const pending: PendingQueueOp[] = [{ threadId: "t", op: "remove", message: "later please" }];
    expect(queueChips(queued.queue, "t", pending)).toEqual([
      { queue: "follow-up", text: "later please", pending: "remove", canPromote: true },
    ]);
    expect(queueChips(queued.queue, "other", pending)[0]?.pending).toBeUndefined();
    expect(queueChips(fixture("follow_up_then_abort").queue, "t", pending)).toEqual([]);
  });

  // spec: UI-062, UI-1988
  test("queue-scoped pending ops match only their own queue and settle independently", () => {
    const steerEdit: PendingQueueOp = { threadId: "t", op: "edit", message: "same", queue: "steering" };
    const followRemove: PendingQueueOp = { threadId: "t", op: "remove", message: "same", queue: "follow-up" };
    expect(queueChips({ steering: ["same"], follow_up: ["same"] }, "t", [steerEdit])).toEqual([
      { queue: "steering", text: "same", pending: "edit", canPromote: false },
      { queue: "follow-up", text: "same", pending: undefined, canPromote: true },
    ]);
    expect(settleQueueOp([steerEdit, followRemove], steerEdit)).toEqual([followRemove]);
  });

  // spec: UI-062, UI-1988
  test("an answered action stops being pending; only removed/promoted true counts as applied", () => {
    const remove: PendingQueueOp = { threadId: "t", op: "remove", message: "m" };
    const promote: PendingQueueOp = { threadId: "t", op: "promote", message: "m" };
    expect(settleQueueOp([remove, promote], remove)).toEqual([promote]);
    expect(queueOpApplied("remove", { removed: true })).toBe(true);
    expect(queueOpApplied("edit", { removed: true })).toBe(true);
    expect(queueOpApplied("edit", { removed: false })).toBe(false);
    expect(queueOpApplied("promote", { promoted: false })).toBe(false);
    expect(queueOpApplied("promote", { removed: true })).toBe(false);
    expect(queueOpApplied("remove", undefined)).toBe(false);
  });

  // spec: UI-1988
  test("removedQueueImages extracts valid images and restoreEditedQueueDraft preserves existing drafts", () => {
    const png = { type: "image" as const, data: "abc", mimeType: "image/png" };
    expect(removedQueueImages({ removed: true })).toEqual([]);
    expect(removedQueueImages(undefined)).toEqual([]);
    expect(removedQueueImages({ removed: true, images: [png, { type: "text", text: "ignore" }] })).toEqual([png]);
    expect(restoreEditedQueueDraft(EMPTY_DRAFT, "steer me", [png])).toEqual({
      text: "steer me",
      images: [png],
      pastes: [],
    });
    const existingImg = { type: "image" as const, data: "def", mimeType: "image/jpeg" };
    const existingPaste = { id: 1, text: "a\nb", lines: 2, chars: 3 };
    expect(
      restoreEditedQueueDraft(
        { text: "typing [Paste #1, +2 lines]", images: [existingImg], pastes: [existingPaste] },
        "fix typo",
        [png],
      ),
    ).toEqual({
      text: "fix typo\n\ntyping [Paste #1, +2 lines]",
      images: [png, existingImg],
      pastes: [existingPaste],
    });
  });

  // spec: UI-1988
  test("tap and double-tap gesture checks reject drags, slow taps, distant taps and shifted chips", () => {
    expect(isTapGesture({ x: 10, y: 10 }, { x: 10 + TAP_MOVE_SLOP_PX, y: 10 })).toBe(true);
    expect(isTapGesture({ x: 10, y: 10 }, { x: 10 + TAP_MOVE_SLOP_PX + 1, y: 10 })).toBe(false);
    const first = { at: 1000, x: 50, y: 50, text: "steer text" };
    expect(isDoubleTap(undefined, first)).toBe(false);
    expect(
      isDoubleTap(first, { at: 1000 + DOUBLE_TAP_MS, x: 50 + DOUBLE_TAP_SLOP_PX, y: 50, text: "steer text" }),
    ).toBe(true);
    expect(isDoubleTap(first, { at: 1000 + DOUBLE_TAP_MS + 1, x: 50, y: 50, text: "steer text" })).toBe(false);
    expect(isDoubleTap(first, { at: 999, x: 50, y: 50, text: "steer text" })).toBe(false);
    expect(isDoubleTap(first, { at: 1100, x: 50 + DOUBLE_TAP_SLOP_PX + 1, y: 50, text: "steer text" })).toBe(false);
    expect(isDoubleTap(first, { at: 1100, x: 50, y: 50, text: "other text" })).toBe(false);
  });

  // spec: UI-2116, UI-2117
  test("backlog helpers format wait ages, breakdowns and rank lagging chats before draining or quiet queues", () => {
    expect(formatQueueWait(10_000, 10_000)).toBe("0s");
    expect(formatQueueWait(10_000, 55_000)).toBe("45s");
    expect(formatQueueWait(10_000, 10_000 + 4 * 60_000)).toBe("4m");
    expect(formatQueueWait(10_000, 10_000 + 2 * 3_600_000)).toBe("2h");
    expect(queueBreakdown({ steering: 2, followUp: 5 })).toBe("2 steer, 5 follow-up");
    expect(queueBreakdown({ steering: 0, followUp: 3 })).toBe("3 follow-up");
    expect(queueBreakdown({ steering: 1, followUp: 0 })).toBe("1 steer");
    expect(queueDepth({ steering: 2, followUp: 5 })).toBe(7);

    const idle = thread("idle", "Idle", "w1");
    const archived = thread("arch", "Archived", "w1", {
      archivedAt: 100,
      queue: { steering: 0, followUp: 9, enqueued: 9, processed: 0, oldestAt: 1, since: 1, lagging: true },
    });
    const steady = thread("steady", "Steady", "w1", {
      queue: { steering: 0, followUp: 2, enqueued: 2, processed: 2, oldestAt: 50, since: 50, lagging: false },
    });
    const laggingSmall = thread("lag-small", "Lagging 3", "w1", {
      queue: { steering: 1, followUp: 2, enqueued: 5, processed: 1, oldestAt: 20, since: 10, lagging: true },
    });
    const laggingBig = thread("lag-big", "Lagging 8", "w1", {
      queue: { steering: 0, followUp: 8, enqueued: 10, processed: 2, oldestAt: 30, since: 10, lagging: true },
    });

    expect(backlogThreads([idle, archived, steady, laggingSmall, laggingBig]).map((t) => t.id)).toEqual([
      "lag-big",
      "lag-small",
      "steady",
    ]);
    expect(laggingThreads([idle, archived, steady, laggingSmall, laggingBig]).map((t) => t.id)).toEqual([
      "lag-big",
      "lag-small",
    ]);
  });
});
