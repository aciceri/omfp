/**
 * `omfp:rail` (UI-1251..UI-1253), the widget of the chat's `transcriptRail` slot: a dial of the user's messages, fixed
 * at the middle of the transcript's right edge. While the user scrolls it is barely there: half a dot peeking in from
 * the edge, no text; on a touch screen it stays there, fainter, between scrolls too. Once the pointer is on the dot or a
 * drag starts the dial opens, the dot sliding in whole: the label of the message whose turn is at the view's top shows,
 * with how far into the session it is (a percentage) and its send time, and the few messages before and after it fan
 * out above and below, turned along an arc and fainter the farther they are. Dragging on the dial turns it as a picker
 * wheel (down brings the earlier ones to the middle), scrolling each new current message to the view's top; letting go
 * focuses it,
 * as `j`/`k` do, and a tap on a label jumps there. The wheel over the dial steps one message at a time. It hides a second
 * after the last scroll unless the pointer is on it or a drag lasts; its fades and turns are CSS transitions of the
 * motion tokens (UI-146).
 *
 * Cheap by design: at most seven labels, no canvas, no layout of the messages; a scroll only reads the row at the
 * view's top once per animation frame, and renders only when the message changed.
 */

import { useTranscriptView } from "omfp/sdk";
import { type PointerEvent, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  dialLabels,
  dragSteps,
  railStops,
  sentLabel,
  sessionPercent,
  shortTitle,
  stopOfRow,
  stopsHolding,
  wheelSteps,
} from "./stops.ts";

/** The dial hides this long after the last scroll. */
export const HIDE_MS = 1000;

/** Scrolls this long after the dial scrolled the transcript are taken for its own. */
export const OWN_SCROLL_MS = 400;

/** The dial's clock and timers: the browser's, replaced by tests to step the hide and own-scroll deadlines. */
export const railTimers = {
  now: (): number => performance.now(),
  set: (run: () => void, ms: number): unknown => setTimeout(run, ms),
  clear: (timer: unknown): void => clearTimeout(timer as ReturnType<typeof setTimeout>),
};

/** The dot marking the dial's middle: half of it peeks in from the edge until the dial opens. */
const DOT_PX = 14;
/** The dial's grip once open: this tall at the middle of the right edge. */
const GRIP_PX = 220;
/** The grip while closed: a touch target around the dot only, so scrolling beside it is left alone. */
const DOT_GRIP_PX = 44;
/** On a touch screen the dot sits this far from the transcript's very edge. */
const TOUCH_DOT_INSET_PX = 6;
/** The dial sits this far left of the slot's middle, so its turned labels keep clear of the scrollbar. */
const EDGE_GAP_PX = 24;
/** The labels turn about a point this far right of their end, beyond the edge. */
const DIAL_RADIUS_PX = 220;

/**
 * The open dial's veil: an ellipse of the transcript's background around the dial's pivot, solid where the labels turn
 * and fading out to nothing, so they read over the conversation without a box of their own.
 */
const VEIL_W_PX = 2 * (DIAL_RADIUS_PX + 300);
const VEIL_H_PX = 760;
/** The veil shows within this much of the slot's right edge. */
const VEIL_BOX_PX = 560;
const VEIL =
  "radial-gradient(ellipse closest-side, color-mix(in oklab, var(--omfp-app-bg) 94%, transparent) 85%, transparent)";

/** Keeps the labels readable over the conversation without a box behind them. */
const HALO = "0 0 3px var(--omfp-app-bg), 0 0 6px var(--omfp-app-bg), 0 0 10px var(--omfp-app-bg)";
const fade = "opacity var(--omfp-dur-2) var(--omfp-ease)";
const turn = "transform var(--omfp-dur-1) var(--omfp-ease), opacity var(--omfp-dur-1) var(--omfp-ease)";

/** A drag on the dial: where it started, from which message, and the label it started on (a tap jumps there). */
interface Drag {
  readonly y: number;
  readonly from: number;
  readonly label: number | undefined;
  moved: boolean;
}

/** Whether the main pointer is coarse (a finger): there the dot stays pinned to the edge, shown or not. */
function useCoarsePointer(): boolean {
  const [query] = useState(() => (typeof matchMedia === "function" ? matchMedia("(pointer: coarse)") : undefined));
  const [coarse, setCoarse] = useState(query?.matches ?? false);
  useEffect(() => {
    if (query === undefined) return;
    const onChange = () => setCoarse(query.matches);
    query.addEventListener?.("change", onChange);
    return () => query.removeEventListener?.("change", onChange);
  }, [query]);
  return coarse;
}

export function RailWidget(): ReactNode {
  const view = useTranscriptView();
  const pinned = useCoarsePointer();
  // The view is a new object whenever the focus or the matches change: the stops follow the outline and rows only.
  const outline = view?.outline;
  const rows = view?.rows ?? 0;
  const stops = useMemo(() => (outline === undefined ? [] : railStops(outline, rows)), [outline, rows]);
  const [shown, setShown] = useState(false);
  const [hovered, setHovered] = useState(false);
  /** The message the drag or the wheel is on; the scroll's otherwise. */
  const [chosen, setChosen] = useState<number | undefined>(undefined);
  const [dragging, setDragging] = useState(false);
  const [atTop, setAtTop] = useState(0);
  const dial = useRef<HTMLDivElement>(null);
  const drag = useRef<Drag | undefined>(undefined);
  const hideTimer = useRef<unknown>(undefined);
  const held = useRef(false);
  held.current = hovered || dragging;
  const draggingRef = useRef(false);
  draggingRef.current = dragging;
  const latest = useRef({ view, stops });
  latest.current = { view, stops };
  const chosenRef = useRef<number | undefined>(undefined);
  chosenRef.current = chosen;
  const atTopRef = useRef(atTop);
  atTopRef.current = atTop;
  /** When the dial last scrolled the transcript itself: the scrolls that follow are its own. */
  const ownScroll = useRef(Number.NEGATIVE_INFINITY);

  const scheduleHide = useCallback(() => {
    railTimers.clear(hideTimer.current);
    hideTimer.current = railTimers.set(() => {
      if (!held.current) {
        setShown(false);
        setChosen(undefined);
      }
    }, HIDE_MS);
  }, []);

  // The transcript's scrolls: the user's show the dial; each moves it to the message at the view's top, read once a
  // frame.
  useEffect(() => {
    if (view === undefined) {
      return;
    }
    // Where the view already is, so the first show does not turn the dial from the first message.
    let frame: number | undefined = requestAnimationFrame(() => {
      frame = undefined;
      const { view: now, stops: list } = latest.current;
      setAtTop(stopOfRow(list, now?.topRow()));
    });
    const unsubscribe = view.subscribe((_position, byUser) => {
      if (byUser) {
        setShown(true);
        scheduleHide();
      }
      if (frame === undefined) {
        frame = requestAnimationFrame(() => {
          frame = undefined;
          const { view: now, stops: list } = latest.current;
          setAtTop(stopOfRow(list, now?.topRow()));
          // A scroll of anyone else's (the wheel over the text, a key) hands the dial back to the view's top, also with
          // the pointer resting on the dial; only a drag keeps its own message.
          if (!draggingRef.current && railTimers.now() - ownScroll.current > OWN_SCROLL_MS) setChosen(undefined);
        });
      }
    });
    return () => {
      unsubscribe();
      if (frame !== undefined) cancelAnimationFrame(frame);
    };
  }, [view, scheduleHide]);

  // Leaving the dial with no drag going lets it hide again.
  useEffect(() => {
    if (shown && !hovered && !dragging) scheduleHide();
  }, [shown, hovered, dragging, scheduleHide]);
  useEffect(() => () => railTimers.clear(hideTimer.current), []);

  /** Turns the dial to message `index` and scrolls it to the view's top; `focus` when the user is done. */
  const goTo = useCallback((index: number, focus: boolean) => {
    const { view: now, stops: list } = latest.current;
    const stop = list[Math.max(0, Math.min(list.length - 1, index))];
    if (now === undefined || stop === undefined) {
      return;
    }
    const target = list.indexOf(stop);
    if (target !== chosenRef.current) {
      navigator.vibrate?.(4);
    }
    chosenRef.current = target;
    setChosen(target);
    ownScroll.current = railTimers.now();
    now.scrollToRow(stop.entry.row, focus);
  }, []);

  // The wheel over the dial steps a message at a time: a listener of its own, so it can keep the page from scrolling.
  const hasDial = stops.length > 1;
  useEffect(() => {
    const element = dial.current;
    if (!hasDial || element === null) {
      return;
    }
    let pending = 0;
    const onWheel = (event: WheelEvent) => {
      if (event.ctrlKey) return;
      event.preventDefault();
      const step = wheelSteps(pending, event.deltaY, event.deltaMode);
      pending = step.pending;
      if (step.steps !== 0) {
        goTo((chosenRef.current ?? atTopRef.current) + step.steps, false);
      }
      setShown(true);
      scheduleHide();
    };
    element.addEventListener("wheel", onWheel, { passive: false });
    return () => element.removeEventListener("wheel", onWheel);
  }, [hasDial, goTo, scheduleHide]);

  // The search's matches change only with the search: their stops are worked out once per change, not per scroll.
  const searchMatches = view?.matches;
  const matchedStops = useMemo(() => stopsHolding(stops, searchMatches ?? []), [stops, searchMatches]);

  if (view === undefined || stops.length < 2) {
    return null;
  }

  const current = chosen ?? atTop;
  const stop = stops[current];
  const matches = matchedStops;
  const focused = view.current === undefined ? undefined : stopOfRow(stops, view.current);
  const open = hovered || dragging;
  const dot = DOT_PX;
  const present = shown || pinned;
  const grip = open ? GRIP_PX : DOT_GRIP_PX;
  /** Where the open dot's middle is, from the grip's right edge (the closed one's is on the edge itself). */
  const dotEnd = pinned ? `${TOUCH_DOT_INSET_PX + DOT_PX / 2}px` : `calc(50% + ${EDGE_GAP_PX / 2}px)`;
  /** The same from the slot's right edge (the veil's box's): the grip is the slot widened by the edge gap. */
  const dotEndInSlot = pinned
    ? `calc(${TOUCH_DOT_INSET_PX + DOT_PX / 2}px - var(--omfp-scrollbar-clearance))`
    : `calc(var(--omfp-gutter) / 2 + ${EDGE_GAP_PX}px)`;

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    const label = (event.target as Element).closest?.("[data-index]")?.getAttribute("data-index");
    drag.current = {
      y: event.clientY,
      from: chosenRef.current ?? current,
      label: label === null || label === undefined ? undefined : Number(label),
      moved: false,
    };
    setDragging(true);
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const now = drag.current;
    if (now === undefined) return;
    const steps = dragSteps(event.clientY - now.y);
    if (steps === 0 && !now.moved) return;
    now.moved = true;
    const index = Math.max(0, Math.min(stops.length - 1, now.from + steps));
    if (index !== chosenRef.current) goTo(index, false);
  };
  const onPointerUp = () => {
    const now = drag.current;
    if (now === undefined) return;
    drag.current = undefined;
    setDragging(false);
    goTo(!now.moved && now.label !== undefined ? now.label : (chosenRef.current ?? current), true);
  };

  return (
    <div
      data-testid="rail"
      data-shown={shown || undefined}
      data-pinned={pinned || undefined}
      data-dragging={dragging || undefined}
      style={{ position: "absolute", inset: 0, opacity: present ? 1 : 0, transition: fade, pointerEvents: "none" }}
    >
      {/* The veil's box ends at the slot's right edge and clips it, so nothing of it reaches past the transcript or
          adds to what scrolls; it is not the grip's child, so it never takes the pointer. */}
      <div
        style={{
          position: "absolute",
          insetBlock: 0,
          insetInlineEnd: 0,
          inlineSize: VEIL_BOX_PX,
          overflow: "hidden",
          pointerEvents: "none",
        }}
      >
        <div
          data-testid="rail-veil"
          style={{
            position: "absolute",
            insetBlockStart: "50%",
            insetInlineEnd: `calc(${dotEndInSlot} + ${DOT_PX / 2 + 6 - DIAL_RADIUS_PX - VEIL_W_PX / 2}px)`,
            inlineSize: VEIL_W_PX,
            blockSize: VEIL_H_PX,
            marginBlockStart: -VEIL_H_PX / 2,
            background: VEIL,
            opacity: open ? 1 : 0,
            pointerEvents: "none",
            transition: fade,
          }}
        />
      </div>
      <div
        ref={dial}
        data-testid="rail-track"
        role="slider"
        aria-label="Messages"
        aria-orientation="vertical"
        aria-valuemin={1}
        aria-valuemax={stops.length}
        aria-valuenow={current + 1}
        aria-valuetext={stop?.entry.text}
        tabIndex={-1}
        style={{
          position: "absolute",
          insetInlineStart: pinned ? 0 : -EDGE_GAP_PX,
          // On a touch screen the grip reaches over the scrollbar's room to the transcript's edge.
          insetInlineEnd: pinned ? "calc(-1 * var(--omfp-scrollbar-clearance))" : 0,
          insetBlockStart: "50%",
          blockSize: grip,
          marginBlockStart: -grip / 2,
          pointerEvents: present ? "auto" : "none",
          cursor: dragging ? "grabbing" : "grab",
          touchAction: "none",
          userSelect: "none",
        }}
        onPointerEnter={() => setHovered(true)}
        onPointerLeave={() => setHovered(false)}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
      >
        <div
          data-testid="rail-thumb"
          data-stop={current}
          style={{
            position: "absolute",
            insetBlockStart: "50%",
            insetInlineEnd: open ? dotEnd : "0px",
            inlineSize: dot,
            blockSize: dot,
            marginBlockStart: -dot / 2,
            marginInlineEnd: -dot / 2,
            borderRadius: "50%",
            background: "var(--omfp-primary)",
            boxShadow: open ? "var(--omfp-pop-shadow)" : "none",
            // Closed, only its inner half shows, as if the rest were past the edge; it slides in whole once open.
            clipPath: open ? "inset(0)" : "inset(0 50% 0 0)",
            opacity: open ? 1 : shown ? 0.7 : 0.45,
            transition: [
              "right var(--omfp-dur-1) var(--omfp-ease)",
              "inset-inline-end var(--omfp-dur-1) var(--omfp-ease)",
              "clip-path var(--omfp-dur-1) var(--omfp-ease)",
            ].join(", "),
          }}
        />
        <div
          data-testid="rail-index"
          data-open={open || undefined}
          style={{
            position: "absolute",
            insetBlockStart: "50%",
            insetInlineEnd: `calc(${dotEnd} + ${DOT_PX / 2 + 6}px)`,
            inlineSize: 0,
            font: "var(--omfp-fs-xs) var(--omfp-font-ui)",
            textShadow: HALO,
          }}
        >
          {dialLabels(stops.length, current).map(({ index, angle, opacity }) => {
            const each = stops[index];
            if (each === undefined) return null;
            const isCurrent = index === current;
            const visible = open;
            return (
              <div
                key={each.entry.row}
                data-testid={isCurrent ? "rail-label" : "rail-stop-label"}
                data-index={index}
                data-match={matches.has(index) || undefined}
                data-focused={focused === index || undefined}
                data-angle={angle}
                style={{
                  position: "absolute",
                  insetBlockStart: 0,
                  insetInlineEnd: 0,
                  maxInlineSize: "min(13rem, 45vw)",
                  transformOrigin: `calc(100% + ${DIAL_RADIUS_PX}px) 50%`,
                  transform: `translateY(-50%) rotate(${angle}deg)`,
                  opacity: visible ? opacity : 0,
                  pointerEvents: visible ? "auto" : "none",
                  textAlign: "end",
                  whiteSpace: "nowrap",
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  cursor: "pointer",
                  color:
                    focused === index
                      ? "var(--omfp-focus-bar)"
                      : isCurrent
                        ? "var(--omfp-on-surface)"
                        : "var(--omfp-on-surface-variant)",
                  fontWeight: isCurrent && open ? 600 : 400,
                  textDecoration: matches.has(index) ? "underline 2px var(--omfp-search-bg)" : "none",
                  transition: turn,
                }}
              >
                {isCurrent && open && (
                  <>
                    <span data-testid="rail-label-meta" style={{ color: "var(--omfp-primary)" }}>
                      {[sessionPercent(each.entry.row, view.rows), sentLabel(each.entry.at, Date.now())]
                        .filter(Boolean)
                        .join(" · ")}
                    </span>{" "}
                  </>
                )}
                <span data-testid={isCurrent ? "rail-label-text" : undefined}>{shortTitle(each.entry.text)}</span>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
