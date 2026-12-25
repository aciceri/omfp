/** Native tools with only a completion or bare failure receipt. One tab stop per strip (UI-1989..UI-1991). */
import { Tooltip, TooltipTrigger } from "omfp/kit";
import { formatDuration, strings, type ToolCard } from "omfp/sdk";
import { type CSSProperties, type KeyboardEvent, memo, type PointerEvent, useId, useRef, useState } from "react";

const text = strings.chat.tool;

/** FNV-1a on the recorded name, independent of the call ID, order, app restart and theme. */
function ink(name: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < name.length; i++) hash = Math.imul(hash ^ name.charCodeAt(i), 0x01000193);
  // Fold the high bits into the low bits before indexing the eight fixed palette slots.
  return (hash ^ (hash >>> 16)) & 7;
}

function describe(card: ToolCard, index: number, count: number) {
  const ms = card.durationMs;
  return text.activityTool(
    card.name,
    card.status === "failed" ? "failed" : "completed",
    index + 1,
    count,
    ms !== undefined && Number.isFinite(ms) ? formatDuration(ms) : undefined,
  );
}

/**
 * The mark of `strip` nearest to a pointer: a mark is a few pixels wide, so the strip takes the pointer for all of them
 * and a tap beside one still names it (UI-1991).
 */
function nearestMark({ currentTarget: strip, target, clientX, clientY }: PointerEvent<HTMLDivElement>): number {
  const marks = Array.from(strip.children);
  const option = target instanceof Element ? target.closest<HTMLElement>('[role="option"]') : null;
  const hit = option ? marks.indexOf(option) : -1;
  if (hit >= 0) return hit;
  let nearest = 0;
  let line = Number.POSITIVE_INFINITY;
  let along = Number.POSITIVE_INFINITY;
  for (const [index, mark] of marks.entries()) {
    const { left, right, top, bottom } = mark.getBoundingClientRect();
    // The nearest line first, then the nearest mark on it.
    const dy = Math.max(top - clientY, 0, clientY - bottom);
    const dx = Math.max(left - clientX, 0, clientX - right);
    if (dy < line || (dy === line && dx < along)) {
      nearest = index;
      line = dy;
      along = dx;
    }
  }
  return nearest;
}

/** One element per call, even for an hours-long task. */
const Mark = memo(function Mark({
  id,
  card,
  index,
  count,
  active,
}: {
  readonly id: string;
  readonly card: ToolCard;
  readonly index: number;
  readonly count: number;
  readonly active: boolean;
}) {
  const anchor = useRef<HTMLSpanElement>(null);
  const failed = card.status === "failed";
  const label = describe(card, index, count);
  const ms = card.durationMs ?? 0;
  const seconds = Number.isFinite(ms) ? Math.max(1, Math.ceil(ms / 1000)) : 1;
  const style: CSSProperties & { readonly "--omfp-activity-seconds": number } = { "--omfp-activity-seconds": seconds };
  return (
    <>
      <span
        ref={anchor}
        role="option"
        tabIndex={-1}
        id={id}
        aria-label={label}
        aria-selected={active}
        className="omfp-tool-strip__mark"
        data-ink={ink(card.name)}
        data-outcome={failed ? "failed" : "completed"}
        style={style}
      >
        {failed && (
          <>
            <span className="omfp-tool-strip__bar" aria-hidden="true" />
            <svg
              className="omfp-tool-strip__cross"
              viewBox="0 0 8 8"
              width="8"
              height="8"
              fill="none"
              aria-hidden="true"
            >
              <path
                d="M1.5 1.5L6.5 6.5M6.5 1.5L1.5 6.5"
                stroke="currentColor"
                strokeWidth="1.75"
                strokeLinecap="round"
              />
            </svg>
          </>
        )}
      </span>
      {active && (
        <TooltipTrigger isOpen>
          <Tooltip triggerRef={anchor} placement="top" className="omfp-tool-strip__tip">
            {label}
          </Tooltip>
        </TooltipTrigger>
      )}
    </>
  );
});

export function ActivityStrip({ cards }: { readonly cards: readonly ToolCard[] }) {
  const id = useId();
  const [selected, inspect] = useState<number | null>(null);
  const card = selected === null ? undefined : cards[selected];
  const failed = cards.reduce((n, entry) => n + (entry.status === "failed" ? 1 : 0), 0);
  function navigate(event: KeyboardEvent<HTMLDivElement>) {
    const from = selected ?? 0;
    let next: number;
    switch (event.key) {
      case "Home":
        next = 0;
        break;
      case "End":
        next = cards.length - 1;
        break;
      case "ArrowLeft":
        next = Math.max(0, from - 1);
        break;
      case "ArrowRight":
        next = Math.min(cards.length - 1, from + 1);
        break;
      case "Escape":
        if (!card) return;
        next = -1;
        break;
      default:
        return;
    }
    event.preventDefault();
    event.stopPropagation();
    inspect(next === -1 ? null : next);
    if (next >= 0) event.currentTarget.children.item(next)?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }
  return (
    <div
      role="listbox"
      className="omfp-tool-strip omfp-focus-ring"
      tabIndex={0}
      aria-orientation="horizontal"
      aria-label={text.activityTools(cards.length, failed)}
      aria-activedescendant={card ? `${id}-${selected}` : undefined}
      onKeyDown={navigate}
      onFocus={() => inspect((previous) => previous ?? 0)}
      onBlur={() => inspect(null)}
      onPointerDown={(event) => {
        event.preventDefault();
        // A finger is captured by the mark it lands on: let go, or its moves along the strip would all name that mark.
        const { target, pointerId } = event;
        if (target instanceof Element && target.hasPointerCapture(pointerId)) target.releasePointerCapture(pointerId);
        event.currentTarget.focus({ preventScroll: true });
        inspect(nearestMark(event));
      }}
      onPointerMove={(event) => inspect(nearestMark(event))}
      onPointerLeave={(event) => {
        if (event.pointerType !== "touch") inspect(null);
      }}
    >
      {cards.map((entry, i) => (
        <Mark
          key={entry.toolCallId}
          id={`${id}-${i}`}
          card={entry}
          count={cards.length}
          index={i}
          active={selected === i}
        />
      ))}
    </div>
  );
}
