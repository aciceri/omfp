/** The queue chips above the composer (UI-062, UI-1988, UI-2116): the kit's queue list and chips (UI-445). */
import type { ThreadState } from "@omfp/core";
import { Badge, Button, QueueChip, QueueList } from "omfp/kit";
import {
  DOUBLE_TAP_MS,
  draftKey,
  FOCUS_COMPOSER,
  FRAME_LAYOUT,
  formatQueueWait,
  isDoubleTap,
  isTapGesture,
  type PendingQueueOp,
  QUEUE_SUMMARY_THRESHOLD,
  type QueueChip as QueuedMessageView,
  type QueueOp,
  queueChips,
  queueOpApplied,
  removedQueueImages,
  restoreEditedQueueDraft,
  settleQueueOp,
  strings,
  type TapPoint,
  useAnnounce,
  useCall,
  useHost,
  useThreadSummary,
  useWindowState,
} from "omfp/sdk";
import { type MouseEvent, type PointerEvent, useEffect, useRef, useState } from "react";
import { PENDING_QUEUE, useClock } from "./state.ts";
import { useCoarsePointer } from "./touch.ts";

/** Whether `target` sits inside one of the chip's action controls (promote / remove), not its message body. */
function isInteractiveTarget(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest("button, a, input, textarea, [role='button']") !== null;
}

/** The queue from the last `queue_update`; actions mark a chip busy until the daemon answers (UI-062, UI-2116). */
export function QueueChips({
  threadId,
  state,
  editable = true,
}: {
  threadId: string;
  state: ThreadState;
  /** Whether the thread's composer can receive a double-tapped queued message for editing (UI-1988). */
  editable?: boolean;
}) {
  const [pending] = useWindowState(PENDING_QUEUE);
  const summary = useThreadSummary(threadId);
  const clock = useClock();
  const chips = queueChips(state.queue, threadId, pending);
  const [collapsed, setCollapsed] = useState(false);
  useEffect(() => {
    if (chips.length === 0) setCollapsed(false);
  }, [chips.length]);
  if (chips.length === 0) {
    return null;
  }
  const pace = summary?.queue;
  const showSummary = chips.length >= QUEUE_SUMMARY_THRESHOLD || pace?.lagging === true;
  const header = showSummary ? (
    <>
      <span className="omfp-composer__queue-count" data-testid="queue-count">
        {strings.chat.queue.count(chips.length)}
      </span>
      {pace?.lagging === true && (
        <Badge tone="warning" data-testid="queue-lagging">
          {strings.chat.queue.lagging}
        </Badge>
      )}
      {pace !== undefined && (
        <span
          className="omfp-composer__queue-pace"
          data-testid="queue-pace"
          title={`${strings.chat.queue.pace(pace.enqueued, pace.processed)} · ${strings.chat.queue.oldest(formatQueueWait(pace.oldestAt, clock.now()))}`}
        >
          {strings.chat.queue.pace(pace.enqueued, pace.processed)} · {formatQueueWait(pace.oldestAt, clock.now())}
        </span>
      )}
      <Button
        size="sm"
        variant="quiet"
        className="omfp-composer__queue-toggle"
        data-testid="queue-toggle"
        aria-expanded={!collapsed}
        aria-label={strings.chat.queue.toggleLabel(collapsed, chips.length)}
        onPress={() => setCollapsed((previous) => !previous)}
      >
        {collapsed ? strings.chat.queue.expand : strings.chat.queue.collapse}
      </Button>
    </>
  ) : undefined;
  return (
    <QueueList
      data-testid="queue"
      aria-label={strings.chat.queue.label}
      {...(header === undefined ? {} : { summary: header, collapsed })}
    >
      {chips.map((chip, index) => (
        // Queue texts may repeat; the position tells them apart.
        // biome-ignore lint/suspicious/noArrayIndexKey: see above
        <QueuedMessage key={`${chip.queue}-${index}`} threadId={threadId} chip={chip} editable={editable} />
      ))}
    </QueueList>
  );
}

function QueuedMessage({ threadId, chip, editable }: { threadId: string; chip: QueuedMessageView; editable: boolean }) {
  const host = useHost();
  const call = useCall();
  const announce = useAnnounce();
  const clock = useClock();
  const touch = useCoarsePointer();
  const [layout] = useWindowState(FRAME_LAYOUT);
  const [, setPending] = useWindowState(PENDING_QUEUE);
  const [, setDraft] = useWindowState(draftKey(threadId));
  const downRef = useRef<{ readonly pointerId: number; readonly x: number; readonly y: number } | undefined>(undefined);
  const lastTapRef = useRef<TapPoint | undefined>(undefined);
  const handledTouchAtRef = useRef<number | undefined>(undefined);
  const phone = touch || layout === "mobile";
  const canEdit = editable && phone;

  const run = (op: QueueOp) => {
    const sent: PendingQueueOp = { threadId, op, message: chip.text, queue: chip.queue };
    setPending((previous) => [...previous, sent]);
    const method = op === "promote" ? "thread.queue.promote" : "thread.queue.remove";
    const queue = chip.queue === "steering" ? "steering" : "followUp";
    const settle = (result: unknown, ok: boolean) => {
      setPending((previous) => settleQueueOp(previous, sent));
      if (!ok || !queueOpApplied(op, result)) {
        announce(strings.chat.queue.gone(chip.text));
        return;
      }
      if (op === "edit") {
        const images = removedQueueImages(result);
        setDraft((previous) => restoreEditedQueueDraft(previous, chip.text, images));
        host.window.set(FOCUS_COMPOSER, threadId);
        announce(strings.chat.queue.editing(chip.text));
      }
    };
    call(method, { threadId, message: chip.text, queue }).then(
      (result) => settle(result, true),
      () => settle(undefined, false),
    );
  };

  const busy = chip.pending !== undefined;

  const onPointerDown = (event: PointerEvent<HTMLLIElement>) => {
    if (!editable || busy || event.pointerType !== "touch" || !event.isPrimary || isInteractiveTarget(event.target)) {
      downRef.current = undefined;
      return;
    }
    downRef.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY };
  };

  const onPointerUp = (event: PointerEvent<HTMLLIElement>) => {
    const down = downRef.current;
    downRef.current = undefined;
    if (
      down === undefined ||
      down.pointerId !== event.pointerId ||
      !editable ||
      busy ||
      event.pointerType !== "touch" ||
      isInteractiveTarget(event.target)
    ) {
      return;
    }
    const up = { x: event.clientX, y: event.clientY };
    if (!isTapGesture(down, up)) {
      lastTapRef.current = undefined;
      return;
    }
    const tap: TapPoint = { at: clock.now(), x: up.x, y: up.y, text: chip.text };
    if (isDoubleTap(lastTapRef.current, tap)) {
      lastTapRef.current = undefined;
      handledTouchAtRef.current = tap.at;
      run("edit");
    } else {
      lastTapRef.current = tap;
    }
  };

  const onPointerCancel = () => {
    downRef.current = undefined;
  };

  const onMouseDown = (event: MouseEvent<HTMLLIElement>) => {
    // Keep compatibility mouse events synthesized right after a touch double-tap from blurring the focused composer.
    const handledAt = handledTouchAtRef.current;
    if (handledAt !== undefined && clock.now() - handledAt <= DOUBLE_TAP_MS) {
      event.preventDefault();
    }
  };

  const onDoubleClick = (event: MouseEvent<HTMLLIElement>) => {
    if (!canEdit || busy || isInteractiveTarget(event.target)) {
      return;
    }
    const handledAt = handledTouchAtRef.current;
    if (handledAt !== undefined && clock.now() - handledAt <= DOUBLE_TAP_MS) {
      return;
    }
    event.preventDefault();
    run("edit");
  };

  return (
    <QueueChip
      kind={chip.queue === "steering" ? "steer" : "follow-up"}
      label={strings.chat.queue.kind[chip.queue]}
      busy={busy}
      data-testid="queue-chip"
      data-queue={chip.queue}
      data-pending={chip.pending}
      data-editable={canEdit ? "true" : undefined}
      promoteLabel={strings.chat.queue.promote}
      removeLabel={strings.chat.queue.remove}
      onPointerDown={onPointerDown}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerCancel}
      onMouseDown={onMouseDown}
      onDoubleClick={onDoubleClick}
      {...(chip.canPromote ? { onPromote: () => run("promote") } : {})}
      onRemove={() => run("remove")}
    >
      {chip.text}
    </QueueChip>
  );
}
