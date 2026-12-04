/** L0 and L4: `omfp:rail`, the chat's dial of the user's messages, over a fake transcript view (UI-1251..UI-1253). */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { TranscriptOutlineEntry, TranscriptScrollListener, TranscriptView } from "../../../app/src/sdk/index.ts";
import { TranscriptViewScope } from "../../../app/src/sdk/index.ts";
import { SLOTS } from "../../src/layout.ts";
import { RailWidget } from "../../src/widgets/rail/index.ts";
import { HIDE_MS, OWN_SCROLL_MS, railTimers } from "../../src/widgets/rail/rail.tsx";
import {
  DIAL_STEP_DEG,
  DRAG_STEP_PX,
  dialLabels,
  dragSteps,
  railStops,
  sentLabel,
  sessionPercent,
  shortTitle,
  stopOfRow,
  stopsHolding,
  WHEEL_STEP_PX,
  wheelSteps,
} from "../../src/widgets/rail/stops.ts";
import { widgetEntry } from "../../src/widgets.ts";

afterEach(cleanup);

/** A clock the tests step: the dial's hide and own-scroll deadlines pass only when `advance` says so. */
const clock = { now: 0, timers: new Map<number, { at: number; run: () => void }>(), next: 1 };
const real = { ...railTimers };
beforeEach(() => {
  clock.now = 0;
  clock.timers.clear();
  railTimers.now = () => clock.now;
  railTimers.set = (run, ms) => {
    const id = clock.next++;
    clock.timers.set(id, { at: clock.now + ms, run });
    return id;
  };
  railTimers.clear = (id) => void clock.timers.delete(id as number);
});
afterEach(() => Object.assign(railTimers, real));

/** Moves the dial's clock `ms` on, running the timers due on the way. */
function advance(ms: number): void {
  act(() => {
    clock.now += ms;
    for (const [id, timer] of [...clock.timers].sort((a, b) => a[1].at - b[1].at)) {
      if (timer.at <= clock.now) {
        clock.timers.delete(id);
        timer.run();
      }
    }
  });
}

const entry = (row: number, role: TranscriptOutlineEntry["role"], text = `message ${row}`): TranscriptOutlineEntry => ({
  row,
  message: row,
  role,
  text,
  at: undefined,
  steering: false,
});

/** Three turns: the first answered with text twice and a tool call, the second with nothing, the last once. */
const OUTLINE: readonly TranscriptOutlineEntry[] = [
  entry(0, "user", "first question"),
  entry(1, "assistant", "thinking aloud"),
  entry(2, "assistant", ""),
  entry(3, "assistant", "the answer"),
  entry(4, "user", "second question"),
  entry(6, "user", "third question"),
  entry(7, "assistant", "done"),
];

describe("rail stops", () => {
  // spec: UI-1251, UI-1252
  test("one stop per message of the user's; a row belongs to the turn of the last stop at or above it", () => {
    const stops = railStops(OUTLINE, 8);
    expect(stops.map((stop) => [stop.entry.row, stop.end])).toEqual([
      [0, 4],
      [4, 6],
      [6, 8],
    ]);
    expect([undefined, 0, 3, 4, 5, 7].map((row) => stopOfRow(stops, row))).toEqual([0, 0, 0, 1, 1, 2]);
    expect([...stopsHolding(stops, [1, 7])]).toEqual([0, 2]);
    // Many stops: the binary search still finds each row's turn.
    const many = railStops(
      Array.from({ length: 200 }, (_, row) => entry(row, row % 2 === 0 ? "user" : "assistant")),
      200,
    );
    expect([0, 1, 101, 198, 199, 500].map((row) => stopOfRow(many, row))).toEqual([0, 0, 50, 99, 99, 99]);
    // A row above every stop (a notice before the first message) marks none.
    expect([...stopsHolding(railStops([entry(2, "user")], 3), [0])]).toEqual([]);
  });

  // spec: UI-1252
  test("a drag turns the dial as a picker wheel: down brings the earlier messages, a step every few pixels", () => {
    expect(dragSteps(0)).toBe(0);
    expect(dragSteps(DRAG_STEP_PX / 2 - 1)).toBe(0);
    expect(dragSteps(DRAG_STEP_PX)).toBe(-1);
    expect(dragSteps(-DRAG_STEP_PX * 2)).toBe(2);
  });

  // spec: UI-1252
  test("a label keeps a few words of its message, cut at a word boundary", () => {
    expect(shortTitle("  fai il\n rebase ")).toBe("fai il rebase");
    expect(shortTitle("spiegami come funziona il pin dello scroll quando arriva la risposta")).toBe(
      "spiegami come funziona il pin…",
    );
    expect(shortTitle("rinomina, per favore, il file", 16)).toBe("rinomina, per…");
    expect(shortTitle("supercalifragilistichespiralidoso", 10)).toBe("supercali…");
  });

  // spec: UI-1252
  test("the dial shows the current stop level and a few on each side turned along an arc, fainter farther out", () => {
    const dial = dialLabels(20, 10, 2);
    expect(dial.map((label) => label.index)).toEqual([8, 9, 10, 11, 12]);
    expect(dial.map((label) => label.angle)).toEqual([2, 1, 0, -1, -2].map((step) => step * DIAL_STEP_DEG));
    expect(dial.map((label) => label.opacity)).toEqual([0.36, 0.6, 1, 0.6, 0.36].map((value) => expect.closeTo(value)));
    // At the ends only the stops there are.
    expect(dialLabels(3, 0, 2).map((label) => label.index)).toEqual([0, 1, 2]);
    expect(dialLabels(0, 0)).toEqual([]);
  });

  // spec: UI-1252
  test("the wheel steps one stop a notch; a touchpad's pixels add up to a step", () => {
    expect(wheelSteps(0, 3, 1)).toEqual({ steps: 1, pending: 0 });
    expect(wheelSteps(0, -1, 2)).toEqual({ steps: -1, pending: 0 });
    expect(wheelSteps(0, 20, 0)).toEqual({ steps: 0, pending: 20 });
    expect(wheelSteps(50, 20, 0)).toEqual({ steps: 1, pending: 70 - WHEEL_STEP_PX });
    expect(wheelSteps(0, -130, 0)).toEqual({ steps: -2, pending: -10 });
  });

  // spec: UI-1252
  test("the open label says how far into the session its message is, not its number", () => {
    expect([0, 4, 7, 9].map((row) => sessionPercent(row, 8))).toEqual(["0%", "57%", "100%", "100%"]);
    expect(sessionPercent(0, 1)).toBe("0%");
  });

  // spec: UI-1252
  test("the label's send time: the time today, the date too on another day, nothing unknown", () => {
    const now = new Date(2026, 5, 10, 18, 0).getTime();
    const today = new Date(2026, 5, 10, 9, 5).getTime();
    const before = new Date(2026, 5, 8, 9, 5).getTime();
    const time = new Date(today).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
    expect(sentLabel(today, now)).toBe(time);
    expect(sentLabel(before, now)).toBe(
      `${new Date(before).toLocaleDateString(undefined, { day: "numeric", month: "short" })} ${time}`,
    );
    expect(sentLabel(undefined, now)).toBe("");
  });
});

/** A transcript view the test drives: its scrolls, the row at its top, and the scrolls the rail asks for. */
function fakeView(outline: readonly TranscriptOutlineEntry[], rows: number, extra: Partial<TranscriptView> = {}) {
  const listeners = new Set<TranscriptScrollListener>();
  const asked: [number, boolean][] = [];
  let top: number | undefined = 0;
  const view: TranscriptView = {
    threadId: "t1",
    outline,
    rows,
    current: undefined,
    matches: [],
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    position: () => ({ scrollTop: 0, scrollHeight: 1000, clientHeight: 500 }),
    topRow: () => top,
    scrollToRow: (row, focus) => {
      asked.push([row, focus]);
    },
    ...extra,
  };
  return {
    view,
    asked,
    /** The transcript scrolled so `row` is at its top; `byUser` when the user moved it. */
    scroll: (row: number | undefined, byUser: boolean) =>
      act(() => {
        top = row;
        for (const listener of listeners) listener({ scrollTop: 0, scrollHeight: 1000, clientHeight: 500 }, byUser);
      }),
  };
}

/** Waits for the next animation frame, after the one a scroll asked for. */
const nextFrame = () =>
  act(() => {
    const { promise, resolve } = Promise.withResolvers<void>();
    requestAnimationFrame(() => resolve());
    return promise;
  });

const rail = () => screen.getByTestId("rail");
const grip = () => screen.getByTestId("rail-track");
const label = () => screen.getByTestId("rail-label");
const shownLabels = () =>
  screen
    .queryAllByTestId("rail-stop-label")
    .filter((each) => each.style.opacity !== "0")
    .map((each) => each.textContent);

describe("omfp:rail", () => {
  // spec: UI-1251, DMN-1219
  test("the flavor fills the chat's rail slot with it; no transcript or fewer than two stops, nothing", async () => {
    expect(SLOTS.transcriptRail).toBe("omfp:rail");
    expect((await import(widgetEntry("rail"))).default).toBe(RailWidget);
    render(<RailWidget />);
    expect(screen.queryByTestId("rail")).toBeNull();
    const { view } = fakeView([entry(0, "user"), entry(1, "assistant")], 2);
    render(
      <TranscriptViewScope value={view}>
        <RailWidget />
      </TranscriptViewScope>,
    );
    expect(screen.queryByTestId("rail")).toBeNull();
  });

  // spec: UI-1251
  test("hidden until the user scrolls, then only a dot and the faint label of the turn at the view's top", async () => {
    const { view, scroll } = fakeView(OUTLINE, 8);
    render(
      <TranscriptViewScope value={view}>
        <RailWidget />
      </TranscriptViewScope>,
    );
    expect([rail().dataset.shown, rail().style.opacity, grip().style.pointerEvents]).toEqual([undefined, "0", "none"]);
    // The view followed the bottom: no scroll of the user's.
    scroll(7, false);
    await nextFrame();
    expect(rail().dataset.shown).toBeUndefined();
    expect(label().textContent).toBe("third question");
    // The user scrolls up into the second turn: the dial, fixed at the middle of the edge, shows its dot alone, its
    // grip no bigger than a touch target around it.
    scroll(5, true);
    await nextFrame();
    expect([rail().dataset.shown, rail().style.opacity, grip().style.pointerEvents]).toEqual(["true", "1", "auto"]);
    expect([grip().style.insetBlockStart, grip().style.blockSize]).toEqual(["50%", "44px"]);
    expect([label().textContent, label().style.opacity]).toEqual(["second question", "0"]);
    expect(screen.getByTestId("rail-veil").style.opacity).toBe("0");
    // Only the dot's inner half peeks in from the edge.
    const dot = screen.getByTestId("rail-thumb");
    expect([dot.style.insetInlineEnd, dot.style.clipPath, dot.style.blockSize]).toEqual([
      "0px",
      "inset(0 50% 0 0)",
      "14px",
    ]);
    expect(shownLabels()).toEqual([]);
    advance(HIDE_MS - 1);
    expect(rail().dataset.shown).toBe("true");
    advance(1);
    expect(rail().dataset.shown).toBeUndefined();
  });

  // spec: UI-1252
  test("the pointer on it opens the dial: the send time, and the messages around fanned out along an arc", async () => {
    const { view, scroll } = fakeView(
      OUTLINE.map((each) => (each.row === 4 ? { ...each, at: new Date(2026, 0, 1, 9, 30).getTime() } : each)),
      8,
    );
    render(
      <TranscriptViewScope value={view}>
        <RailWidget />
      </TranscriptViewScope>,
    );
    scroll(5, true);
    await nextFrame();
    fireEvent.pointerEnter(grip());
    expect(screen.getByTestId("rail-index").dataset.open).toBe("true");
    expect(grip().style.blockSize).toBe("220px");
    // A veil of the background fades in behind the labels.
    expect(screen.getByTestId("rail-veil").style.opacity).toBe("1");
    // The dot slides in whole.
    const dot = screen.getByTestId("rail-thumb");
    expect([dot.style.insetInlineEnd, dot.style.clipPath]).toEqual(["calc(50% + 12px)", "inset(0)"]);
    expect(screen.getByTestId("rail-label-meta").textContent).toStartWith("57% · ");
    expect([label().style.opacity, label().style.whiteSpace]).toEqual(["1", "nowrap"]);
    expect(shownLabels()).toEqual(["first question", "third question"]);
    expect(screen.getAllByTestId("rail-stop-label").map((each) => each.dataset.angle)).toEqual([
      String(DIAL_STEP_DEG),
      String(-DIAL_STEP_DEG),
    ]);
    fireEvent.pointerLeave(grip());
    expect(shownLabels()).toEqual([]);
  });

  // spec: UI-1251
  test("on a touch screen the half dot stays at the edge between scrolls, fainter, still without text", async () => {
    const coarse = { matches: true, addEventListener: () => {}, removeEventListener: () => {} };
    const saved = window.matchMedia;
    window.matchMedia = ((query: string) => ({ ...coarse, matches: query === "(pointer: coarse)" })) as never;
    try {
      const { view } = fakeView(OUTLINE, 8);
      render(
        <TranscriptViewScope value={view}>
          <RailWidget />
        </TranscriptViewScope>,
      );
      await nextFrame();
      expect([rail().dataset.pinned, rail().dataset.shown, rail().style.opacity]).toEqual(["true", undefined, "1"]);
      expect(grip().style.pointerEvents).toBe("auto");
      expect(screen.getByTestId("rail-thumb").style.opacity).toBe("0.45");
      expect(label().style.opacity).toBe("0");
    } finally {
      window.matchMedia = saved;
    }
  });

  // spec: UI-1252, UI-1253
  test("dragging turns it a message every few pixels, scrolling each to the top; letting go focuses it", async () => {
    const { view, scroll, asked } = fakeView(OUTLINE, 8);
    render(
      <TranscriptViewScope value={view}>
        <RailWidget />
      </TranscriptViewScope>,
    );
    scroll(5, true);
    await nextFrame();
    fireEvent.pointerDown(grip(), { button: 0, pointerId: 1, clientY: 100 });
    expect(rail().dataset.dragging).toBe("true");
    // Less than a step scrolls nothing; up a step brings the next; down two, the first; past it, it stays.
    fireEvent.pointerMove(grip(), { pointerId: 1, clientY: 105 });
    fireEvent.pointerMove(grip(), { pointerId: 1, clientY: 100 - DRAG_STEP_PX });
    fireEvent.pointerMove(grip(), { pointerId: 1, clientY: 100 + DRAG_STEP_PX });
    fireEvent.pointerMove(grip(), { pointerId: 1, clientY: 100 + DRAG_STEP_PX * 3 });
    expect(asked).toEqual([
      [6, false],
      [0, false],
    ]);
    expect(label().textContent).toStartWith("0%");
    // Let go: the message is focused, as `j`/`k` would; the dial then stays while the pointer is on it.
    fireEvent.pointerUp(grip(), { pointerId: 1 });
    expect(asked.at(-1)).toEqual([0, true]);
    expect(rail().dataset.dragging).toBeUndefined();
    fireEvent.pointerEnter(grip());
    advance(HIDE_MS * 2);
    expect(rail().dataset.shown).toBe("true");
    fireEvent.pointerLeave(grip());
    advance(HIDE_MS);
    expect(rail().dataset.shown).toBeUndefined();
  });

  // spec: UI-1252, UI-1253
  test("a tap on a label jumps to its message and focuses it", async () => {
    const { view, scroll, asked } = fakeView(OUTLINE, 8);
    render(
      <TranscriptViewScope value={view}>
        <RailWidget />
      </TranscriptViewScope>,
    );
    scroll(5, true);
    await nextFrame();
    fireEvent.pointerEnter(grip());
    const third = screen.getAllByTestId("rail-stop-label")[1] as HTMLElement;
    fireEvent.pointerDown(third, { button: 0, pointerId: 1, clientY: 50 });
    fireEvent.pointerUp(grip(), { pointerId: 1 });
    expect(asked).toEqual([[6, true]]);
  });

  // spec: UI-1252, UI-1253
  test("the wheel over the dial steps a message at a time and keeps the page from scrolling", async () => {
    const { view, scroll, asked } = fakeView(OUTLINE, 8);
    render(
      <TranscriptViewScope value={view}>
        <RailWidget />
      </TranscriptViewScope>,
    );
    scroll(0, true);
    await nextFrame();
    fireEvent.pointerEnter(grip());
    const wheel = (deltaY: number, deltaMode: number) => {
      const event = new WheelEvent("wheel", { deltaY, deltaMode, bubbles: true, cancelable: true });
      act(() => void grip().dispatchEvent(event));
      return event.defaultPrevented;
    };
    expect(wheel(3, 1)).toBe(true);
    expect(wheel(3, 1)).toBe(true);
    // Past the last stop it stays there; a touchpad's small deltas add up.
    wheel(3, 1);
    wheel(-30, 0);
    wheel(-40, 0);
    expect(asked).toEqual([
      [4, false],
      [6, false],
      [6, false],
      [4, false],
    ]);
    expect(screen.getByTestId("rail-label-text").textContent).toBe("second question");
    // A scroll the dial did not cause (a key, the wheel over the text) hands it back to the turn at the view's top,
    // also with the pointer still resting on the dial.
    advance(OWN_SCROLL_MS + 1);
    scroll(0, true);
    await nextFrame();
    expect(screen.getByTestId("rail-label-text").textContent).toBe("first question");
  });

  // spec: UI-1251
  test("the labels of turns holding a search match or the focused message are marked", () => {
    const { view } = fakeView(OUTLINE, 8, { matches: [1, 7], current: 4 });
    render(
      <TranscriptViewScope value={view}>
        <RailWidget />
      </TranscriptViewScope>,
    );
    const labels = [...screen.getAllByTestId(/^rail-(stop-)?label$/)].sort(
      (a, b) => Number(a.dataset.index) - Number(b.dataset.index),
    );
    expect(labels.map((each) => [each.dataset.match ?? "", each.dataset.focused ?? ""])).toEqual([
      ["true", ""],
      ["", "true"],
      ["true", ""],
    ]);
  });
});
