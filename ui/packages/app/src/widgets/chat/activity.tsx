/** An agent's work as a strip of marks: native tools with only a completion or bare failure receipt (UI-1989..UI-1991),
 * or all the calls and thinking between two things the agent says (UI-2130, UI-2131). One tab stop per strip. */
import { Tooltip, TooltipTrigger } from "omfp/kit";
import { formatDuration, opensStep, strings, type ToolCard, type TranscriptStep } from "omfp/sdk";
import {
  type CSSProperties,
  type KeyboardEvent,
  type MouseEvent,
  memo,
  useCallback,
  useId,
  useRef,
  useState,
} from "react";

const text = strings.chat.tool;

type Outcome = keyof typeof text.markOutcome;

/** FNV-1a on the recorded name, independent of the call ID, order, app restart and theme. */
function ink(name: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < name.length; i++) hash = Math.imul(hash ^ name.charCodeAt(i), 0x01000193);
  // Fold the high bits into the low bits before indexing the eight fixed palette slots.
  return (hash ^ (hash >>> 16)) & 7;
}

/** How a call's mark is drawn. A call still being written or waiting is as live as one that runs. */
export function outcomeOf(status: ToolCard["status"]): Outcome {
  switch (status) {
    case "succeeded":
      return "completed";
    case "failed":
    case "interrupted":
      return status;
    default:
      return "running";
  }
}

/** What thinking is called, by its mark and by its block: its latest title while `live`, its first one after (UI-694). */
export function thinkingLabel(thinking: string, live: boolean): string {
  return thinkingTitle(thinking, live) ?? (live ? strings.chat.thinkingLive : strings.chat.thought);
}

/** Summary sections have a bold-only line. Use the latest complete title live, the first once settled (UI-694). */
function thinkingTitle(thinking: string, live: boolean): string | undefined {
  const sections = /^ {0,3}\*\*([^*\s](?:[^*\r\n]*[^*\s])?)\*\*[ \t]*\r?$/gm;
  let title: string | undefined;
  for (let section = sections.exec(thinking); section !== null; section = sections.exec(thinking)) {
    title = section[1];
    if (!live) break;
  }
  return title;
}

/** The color of thinking: one the tools it mostly stands between (each harness's read, edit, write and command) lack. */
const THINKING_INK = 1;

/** What a mark draws and says. */
interface Drawn {
  readonly ink: number;
  readonly outcome: Outcome;
  readonly facts: readonly string[];
  readonly seconds: number;
  readonly call: string | undefined;
}

function drawn(step: TranscriptStep, live: boolean): Drawn {
  if (step.type === "thinking") {
    // No harness records how long a thought took.
    const facts = [thinkingLabel(step.text, live)];
    return { ink: THINKING_INK, outcome: live ? "running" : "completed", facts, seconds: 1, call: undefined };
  }
  const { name, status, toolCallId, durationMs } = step.card;
  const outcome = outcomeOf(status);
  const ms = durationMs !== undefined && Number.isFinite(durationMs) ? durationMs : undefined;
  const duration = ms === undefined ? text.noDuration : formatDuration(ms);
  return {
    ink: ink(name),
    outcome,
    facts: [name, text.markOutcome[outcome], ...(outcome === "running" ? [] : [duration])],
    seconds: Math.max(1, Math.ceil((ms ?? 0) / 1000)),
    call: toolCallId === "" ? undefined : toolCallId,
  };
}

/**
 * The mark of `strip` nearest to a pointer: a mark is a few pixels wide, so the strip takes the pointer for all of them
 * and a tap beside one still names it (UI-1991).
 */
function nearestMark({ currentTarget: strip, target, clientX, clientY }: MouseEvent<HTMLDivElement>): number {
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

/** One element per call, even for an hours-long task; it renders again only when its step changes or one is added, so a
 * delta costs the live mark alone (UI-191). */
const Mark = memo(function Mark({
  id,
  step,
  live,
  opens,
  index,
  count,
  active,
}: {
  readonly id: string;
  readonly step: TranscriptStep;
  readonly live: boolean;
  /** Pressing it shows what it stands for (UI-2131). */
  readonly opens: boolean;
  readonly index: number;
  readonly count: number;
  readonly active: boolean;
}) {
  const anchor = useRef<HTMLSpanElement>(null);
  const { ink: color, outcome, facts, seconds, call } = drawn(step, live);
  const label = text.mark(facts, index + 1, count);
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
        data-ink={color}
        data-outcome={outcome}
        data-call={call}
        data-opens={opens ? "" : undefined}
        style={style}
      >
        {outcome === "failed" && (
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

/**
 * The marks of `steps`, named `label`. The last one is `live` while the reply it belongs to streams. `onOpen` takes the
 * index of a pressed mark that has more to show (UI-2131).
 */
export function ActivityStrip({
  steps,
  label,
  live = false,
  onOpen,
}: {
  readonly steps: readonly TranscriptStep[];
  readonly label: string;
  readonly live?: boolean;
  readonly onOpen?: (index: number) => void;
}) {
  const id = useId();
  const [selected, inspect] = useState<number | null>(null);
  const current = selected !== null && selected < steps.length ? selected : undefined;
  const open = useCallback(
    (index: number | undefined) => {
      const step = index === undefined ? undefined : steps[index];
      if (index !== undefined && step !== undefined && opensStep(step)) onOpen?.(index);
    },
    [onOpen, steps],
  );
  function navigate(event: KeyboardEvent<HTMLDivElement>) {
    const from = selected ?? 0;
    let next: number;
    switch (event.key) {
      case "Home":
        next = 0;
        break;
      case "End":
        next = steps.length - 1;
        break;
      case "ArrowLeft":
        next = Math.max(0, from - 1);
        break;
      case "ArrowRight":
        next = Math.min(steps.length - 1, from + 1);
        break;
      case "Escape":
        if (current === undefined) return;
        next = -1;
        break;
      case "Enter":
      case " ":
        if (onOpen === undefined || current === undefined) return;
        next = current;
        open(current);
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
      aria-label={label}
      aria-activedescendant={current === undefined ? undefined : `${id}-${current}`}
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
      onClick={(event) => open(nearestMark(event))}
    >
      {steps.map((step, i) => (
        <Mark
          // Steps are only added at the end, so the index is a stable key; a provider may use a call's id twice.
          // biome-ignore lint/suspicious/noArrayIndexKey: see above
          key={i}
          id={`${id}-${i}`}
          step={step}
          live={live && i === steps.length - 1}
          opens={onOpen !== undefined && opensStep(step)}
          count={steps.length}
          index={i}
          active={current === i}
        />
      ))}
    </div>
  );
}
