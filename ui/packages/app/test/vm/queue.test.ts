import { describe, expect, test } from "bun:test";
import { EMPTY_DRAFT } from "../../src/sdk/keys.ts";
import {
  DOUBLE_TAP_MS,
  DOUBLE_TAP_SLOP_PX,
  isDoubleTap,
  isTapGesture,
  type PendingQueueOp,
  queueChips,
  queueOpApplied,
  removedQueueImages,
  restoreEditedQueueDraft,
  settleQueueOp,
  TAP_MOVE_SLOP_PX,
} from "../../src/vm/queue.ts";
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
});
