/**
 * What `omfp:rail` shows (UI-1251, UI-1252), from the transcript's outline: one stop per message of the user's; the
 * labels of the dial around the current one; the stops whose turn holds a search match or the focused row; the steps a
 * drag or the wheel takes. Pure: the widget (`rail.tsx`) draws it.
 */

import type { TranscriptOutlineEntry } from "omfp/sdk";

/** One of the user's messages, a stop of the dial, with where its turn ends. */
export interface RailStop {
  readonly entry: TranscriptOutlineEntry;
  /** The first row of the next turn (the transcript's row count for the last). */
  readonly end: number;
}

/** The dial's stops: the user's messages in order. */
export function railStops(outline: readonly TranscriptOutlineEntry[], rows: number): readonly RailStop[] {
  const prompts = outline.filter((entry) => entry.role === "user");
  return prompts.map((entry, index) => ({ entry, end: prompts[index + 1]?.row ?? rows }));
}

/**
 * The stop whose turn holds `row`: the last one at or above it; the first for a row above every stop. A binary search,
 * so marking many search matches stays cheap.
 */
export function stopOfRow(stops: readonly RailStop[], row: number | undefined): number {
  if (row === undefined) {
    return 0;
  }
  // Stops are in row order: a binary search for the last one at or above the row.
  let low = 0;
  let high = stops.length - 1;
  let found = 0;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if ((stops[middle]?.entry.row ?? Number.POSITIVE_INFINITY) <= row) {
      found = middle;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return found;
}

/** Drag pixels that turn the dial by one stop. */
export const DRAG_STEP_PX = 28;

/**
 * The stops a vertical drag of `dy` pixels turns the dial by, as a picker wheel: dragging down brings the earlier ones
 * to the middle (negative), dragging up the later ones.
 */
export function dragSteps(dy: number): number {
  const steps = -Math.round(dy / DRAG_STEP_PX);
  return steps === 0 ? 0 : steps;
}

/** The stops whose turn holds one of `rows` (the search's matches, the focused row). */
export function stopsHolding(stops: readonly RailStop[], rows: readonly number[]): ReadonlySet<number> {
  return new Set(
    rows.filter((row) => stops.length > 0 && row >= (stops[0]?.entry.row ?? 0)).map((row) => stopOfRow(stops, row)),
  );
}

/** The dial's labels keep at most this many characters of a message's text. */
export const TITLE_CHARS = 32;

/**
 * A message's text as the dial labels it (UI-1252): cut at a word boundary to at most `max` characters, `…` after
 * a cut; a single word longer than that is cut where it reaches it.
 */
export function shortTitle(text: string, max = TITLE_CHARS): string {
  const flat = text.split(/\s+/).filter(Boolean).join(" ");
  if ([...flat].length <= max) return flat;
  const head = [...flat].slice(0, max - 1).join("");
  const space = head.lastIndexOf(" ");
  return `${(space > max / 3 ? head.slice(0, space) : head).replace(/[\s,.;:!?-]+$/, "")}…`;
}

/** How many stops the dial shows on each side of the current one. */
export const DIAL_SPAN = 3;
/** The dial's turn between a stop and the next, in degrees. */
export const DIAL_STEP_DEG = 12;

/** A label of the dial: its stop, its turn on the dial (negative below the current one) and its fade. */
export interface DialLabel {
  readonly index: number;
  readonly angle: number;
  readonly opacity: number;
}

/**
 * The labels of the dial (UI-1252): the current stop's level at the dial's middle, up to `span` stops before
 * it turned up and after it turned down, {@link DIAL_STEP_DEG} apart, each fainter the farther it is.
 */
export function dialLabels(count: number, current: number, span = DIAL_SPAN): readonly DialLabel[] {
  const labels: DialLabel[] = [];
  for (let index = Math.max(0, current - span); index <= Math.min(count - 1, current + span); index++) {
    const offset = index - current;
    labels.push({
      index,
      angle: offset === 0 ? 0 : -offset * DIAL_STEP_DEG,
      opacity: offset === 0 ? 1 : 0.6 ** Math.abs(offset),
    });
  }
  return labels;
}

/** Wheel pixels that make one step from stop to stop, so a touchpad's stream of small deltas does not race. */
export const WHEEL_STEP_PX = 60;

/**
 * Turns wheel deltas into steps of one stop: a notch in lines or pages is a step each, pixels add up to
 * {@link WHEEL_STEP_PX} per step. Answers the steps to take (negative up) and the pixels left over.
 */
export function wheelSteps(pending: number, deltaY: number, deltaMode: number): { steps: number; pending: number } {
  if (deltaMode !== 0) {
    return { steps: Math.sign(deltaY), pending: 0 };
  }
  const total = pending + deltaY;
  const steps = Math.trunc(total / WHEEL_STEP_PX);
  return { steps, pending: total - steps * WHEEL_STEP_PX };
}

/** How far into the session row `row` of `rows` is, as the open dial shows it: 0% at the top, 100% at the last row. */
export function sessionPercent(row: number, rows: number): string {
  return `${rows < 2 ? 0 : Math.round((Math.min(row, rows - 1) / (rows - 1)) * 100)}%`;
}

/** A send time as the label shows it: the time today, the date and time on another day; nothing when unknown. */
export function sentLabel(at: number | undefined, now: number): string {
  if (at === undefined) {
    return "";
  }
  const sent = new Date(at);
  const time = sent.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  return sent.toDateString() === new Date(now).toDateString()
    ? time
    : `${sent.toLocaleDateString(undefined, { day: "numeric", month: "short" })} ${time}`;
}
