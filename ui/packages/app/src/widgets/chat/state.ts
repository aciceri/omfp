/**
 * Window state private to the conversation widgets (kept outside React so it survives virtualized rows unmounting and
 * thread switches, UI-010), the selected thread, and the clock the countdowns read (injected in tests, UI-073).
 */

import type { ThreadView } from "@omfp/client";
import type { AskForm, FormDraft, PendingQueueOp, TranscriptDetail, VirtualItem } from "omfp/sdk";
import {
  type Draft,
  INITIAL_PIN,
  type PinState,
  SELECTED_THREAD,
  SHOW_IO,
  useClock,
  useHost,
  useThread,
  useWindowState,
  type WindowKey,
  windowKey,
} from "omfp/sdk";
import { useCallback, useEffect, useState } from "react";

export { type Clock, ClockContext, useClock } from "omfp/sdk";

/** Queue actions sent and not yet answered (UI-062). */
export const PENDING_QUEUE = windowKey<readonly PendingQueueOp[]>("chat/pendingQueue", []);

/** Threads with an in-flight `thread.abort` call (UI-063). */
export const ABORTING = windowKey<readonly string[]>("chat/aborting", []);

/** `<threadId>/<interactionId>` of requests answered from this window (no "answered elsewhere" row, UI-072). */
export const ANSWERED_HERE = windowKey<readonly string[]>("chat/answeredHere", []);

/** `<threadId>/<interactionId>` of closed rows the user dismissed. */
export const DISMISSED = windowKey<readonly string[]>("chat/dismissed", []);

/** When each `<threadId>/<interactionId>` was first shown, for its countdown (UI-073). */
export const SHOWN_AT = windowKey<Readonly<Record<string, number>>>("chat/shownAt", {});
/** When live tools and composer activities were first observed in this window (UI-1274, UI-695). */
const OBSERVED_AT = windowKey<Readonly<Record<string, number>>>("chat/observedAt", {});

/** `ask` forms being filled, by `<threadId>/<interactionId>` (UI-071). */
export const ASK_FORMS = windowKey<Readonly<Record<string, AskForm>>>("chat/askForms", {});

/** omp's HTML forms being filled, by `<threadId>/<interactionId>` (UI-074). */
export const FORM_DRAFTS = windowKey<Readonly<Record<string, FormDraft>>>("chat/formDrafts", {});

/** Expanded state of cards and disclosures the user toggled, by card key; absent = its default. */
const EXPANDED = windowKey<Readonly<Record<string, boolean>>>("chat/expanded", {});

/** Scrolling of each transcript, so switching threads keeps the position (UI-042). `place` is its thread's id, or names
 * another transcript of that thread, whose rows are laid out differently (UI-2133). */
export function pinKey(place: string): WindowKey<PinState> {
  let key = PIN_KEYS.get(place);
  if (key === undefined) {
    key = windowKey<PinState>(`chat/pin/${place}`, INITIAL_PIN);
    PIN_KEYS.set(place, key);
  }
  return key;
}

const PIN_KEYS = new Map<string, WindowKey<PinState>>();

/** Measured item sizes of each transcript, by `place` as in {@link pinKey}, so a remount lays out (and restores its
 * position) as before. */
export function measurementsKey(place: string): WindowKey<readonly VirtualItem[]> {
  let key = MEASUREMENT_KEYS.get(place);
  if (key === undefined) {
    key = windowKey<readonly VirtualItem[]>(`chat/measurements/${place}`, []);
    MEASUREMENT_KEYS.set(place, key);
  }
  return key;
}

const MEASUREMENT_KEYS = new Map<string, WindowKey<readonly VirtualItem[]>>();

/** The draft `Ctrl-C` last cleared in each thread's composer, which `u` restores (UI-063). */
export function clearedDraftKey(threadId: string): WindowKey<Draft | undefined> {
  let key = CLEARED_DRAFT_KEYS.get(threadId);
  if (key === undefined) {
    key = windowKey<Draft | undefined>(`chat/clearedDraft/${threadId}`, undefined);
    CLEARED_DRAFT_KEYS.set(threadId, key);
  }
  return key;
}

const CLEARED_DRAFT_KEYS = new Map<string, WindowKey<Draft | undefined>>();

/** `<threadId>/<interactionId>`. */
export function interactionKey(threadId: string, interactionId: string): string {
  return `${threadId}/${interactionId}`;
}

/** The selected thread's id and view (`undefined` until its snapshot arrives). */
export function useSelectedThread(): { threadId: string | undefined; view: ThreadView | undefined } {
  const [threadId] = useWindowState(SELECTED_THREAD);
  return { threadId, view: useThread(threadId) };
}

/** How much the chat shows of the agent's work: squares, until the user asks for the I/O (UI-2130, UI-2132). */
export function useChatDetail(): TranscriptDetail {
  const [showIo] = useWindowState(SHOW_IO);
  return showIo ? "full" : "squares";
}

/** A card's expanded state and its toggle, kept in {@link EXPANDED}. */
export function useExpanded(cardKey: string, byDefault: boolean): [boolean, (expanded: boolean) => void] {
  const [expanded, setExpanded] = useWindowState(EXPANDED);
  const set = useCallback(
    (value: boolean) => setExpanded((previous) => ({ ...previous, [cardKey]: value })),
    [cardKey, setExpanded],
  );
  return [expanded[cardKey] ?? byDefault, set];
}

/** Which cards the user has open, for cards with nothing in their place while closed (UI-2131), and a toggle. */
export function useOpenCards(): readonly [isOpen: (cardKey: string) => boolean, toggle: (cardKey: string) => void] {
  const [expanded, setExpanded] = useWindowState(EXPANDED);
  const toggle = useCallback(
    (cardKey: string) => setExpanded((previous) => ({ ...previous, [cardKey]: previous[cardKey] !== true })),
    [setExpanded],
  );
  return [(cardKey) => expanded[cardKey] === true, toggle];
}

/** Expands the cards and disclosures `keys` name, as if the user had (conversation search, UI-736); the caller does
 * not render again when a card changes. */
export function useExpandCards(): (keys: readonly string[]) => void {
  const { window } = useHost();
  return useCallback(
    (keys: readonly string[]) =>
      window.set(EXPANDED, (previous) =>
        keys.every((key) => previous[key] === true)
          ? previous
          : { ...previous, ...Object.fromEntries(keys.map((key) => [key, true])) },
      ),
    [window],
  );
}

/**
 * Milliseconds since `key` was first observed active in this window. A settled item never observed live has no
 * elapsed time; an observed item keeps its last elapsed value when it settles (UI-1274, UI-695).
 */
export function useObservedElapsed(key: string, active: boolean): number | undefined {
  const clock = useClock();
  const [observedAt, setObservedAt] = useWindowState(OBSERVED_AT);
  const startedAt = observedAt[key];
  const [now, setNow] = useState(() => clock.now());
  useEffect(() => {
    if (!active || startedAt !== undefined) {
      return;
    }
    const observed = clock.now();
    setNow(observed);
    setObservedAt((previous) => (previous[key] === undefined ? { ...previous, [key]: observed } : previous));
  }, [active, clock, key, setObservedAt, startedAt]);
  useEffect(() => {
    if (!active) {
      return undefined;
    }
    setNow(clock.now());
    return clock.every(100, () => setNow(clock.now()));
  }, [active, clock]);
  if (startedAt === undefined) {
    return active ? 0 : undefined;
  }
  return Math.max(0, now - startedAt);
}

/**
 * Records when each of the live items `keys` was first observed in this window, as {@link useObservedElapsed} does,
 * for items not rendered yet: the reads of a collapsed read group (UI-765), whose elapsed time then counts from there.
 */
export function useObserved(keys: readonly string[]): void {
  const clock = useClock();
  const [observedAt, setObservedAt] = useWindowState(OBSERVED_AT);
  // One string, so the effect runs again only when the set of keys not observed yet changes.
  const unobserved = keys.filter((key) => observedAt[key] === undefined).join("\n");
  useEffect(() => {
    if (unobserved === "") {
      return;
    }
    const observed = clock.now();
    setObservedAt((previous) => {
      const added = unobserved.split("\n").filter((key) => previous[key] === undefined);
      return added.length === 0
        ? previous
        : { ...previous, ...Object.fromEntries(added.map((key) => [key, observed])) };
    });
  }, [clock, unobserved, setObservedAt]);
}
