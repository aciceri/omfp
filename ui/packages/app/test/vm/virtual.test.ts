import { describe, expect, test } from "bun:test";
import {
  arrivalScroll,
  halfPageScrollTop,
  INITIAL_PIN,
  isScrollUpKey,
  keyScrollTop,
  mountScrollTop,
  movedUpByUser,
  navTarget,
  nextScrollPosition,
  type PinState,
  ProgrammaticScrolls,
  pagerScroll,
  pinReducer,
  refocusAfterScroll,
  TouchScrollGuard,
} from "../../src/vm/virtual.ts";

/** A scroll event to `scrollTop` from `previousScrollTop` (none: the first), the content `previousScrollHeight` tall
 * before (by default as now). */
const scroll = (
  scrollTop: number,
  scrollHeight: number,
  clientHeight: number,
  previousScrollTop?: number,
  previousScrollHeight = scrollHeight,
) =>
  ({
    type: "scroll",
    scrollTop,
    scrollHeight,
    clientHeight,
    previous:
      previousScrollTop === undefined
        ? undefined
        : { scrollTop: previousScrollTop, scrollHeight: previousScrollHeight, clientHeight },
  }) as const;

describe("pinning", () => {
  // spec: UI-042
  test("scrolling up unpins and reaching the bottom pins again", () => {
    let state: PinState = pinReducer(INITIAL_PIN, scroll(4400, 5000, 600));
    expect(state.pinned).toBe(true);
    state = pinReducer(state, { type: "userScrollUp" });
    state = pinReducer(state, scroll(1200, 5000, 600));
    expect(state.pinned).toBe(false);
    state = pinReducer(state, scroll(5000 - 620, 5000, 600));
    expect(state.pinned).toBe(true);
  });

  // spec: UI-042
  test("layout shifts keep the view pinned", () => {
    // Content grew under a pinned view: the position stays, the bottom moved away.
    let state = pinReducer(INITIAL_PIN, scroll(1000, 4000, 600, 1000));
    expect(state.pinned).toBe(true);
    // Content shrank: the browser clamped the position to the new end.
    state = pinReducer(state, scroll(800, 1400, 600, 1000, 1600));
    expect(state.pinned).toBe(true);
  });

  // spec: UI-042
  test("a scroll up away from the bottom unpins without any input event (WebKitGTK's scrollbar sends none)", () => {
    const state = pinReducer(INITIAL_PIN, scroll(3000, 4000, 600, 3400));
    expect([state.pinned, mountScrollTop(state)]).toEqual([false, 3000]);
  });

  // spec: UI-042
  test("a scroll up of a few pixels unpins even within the threshold: smooth scrolling and touchpads step that small", () => {
    // WebKitGTK's first frame of a wheel notch while a reply streams: 5 px up from the end.
    let state = pinReducer(INITIAL_PIN, scroll(12502, 13106, 600, 12507));
    expect([state.pinned, mountScrollTop(state)]).toEqual([false, 12502]);
    // The next frames move further up; nothing pins it again.
    state = pinReducer(state, scroll(12490, 13126, 600, 12502));
    expect(state.pinned).toBe(false);
    // No move (a scroll event after a follow already saw the position): still unpinned within the threshold.
    expect(pinReducer(state, scroll(12490, 13106, 600, 12490)).pinned).toBe(false);
    // Moving down into the threshold pins again.
    expect(pinReducer(state, scroll(12500, 13120, 600, 12490)).pinned).toBe(true);
  });

  // spec: UI-042
  test("a scroll event that did not move the view changes nothing, even at the very end", () => {
    // A follow put the view at the end (12507) and WebKitGTK dispatches its scroll event at the next frame, after the
    // user's wheel unpinned the view: it must not pin it again before the wheel's smooth scrolling moves it.
    const wheeled = pinReducer(INITIAL_PIN, { type: "userScrollUp" });
    expect(pinReducer(wheeled, scroll(12507, 13107, 600, 12507)).pinned).toBe(false);
    // Clamped to the end of content that shrank (e.g. a tool card collapsing or folding): stays unpinned so the next
    // message does not pull the user back to the bottom.
    expect(pinReducer(wheeled, scroll(12407, 13007, 600, 12507, 13107)).pinned).toBe(false);
    // The first frame of the wheel's smooth scroll, 2 px up from WebKitGTK's end (-1 below): stays unpinned.
    expect(pinReducer(wheeled, scroll(12454, 13055, 600, 12456)).pinned).toBe(false);
  });

  // spec: UI-042
  test("consecutive sub-pixel or 1 px upward scrolls accumulate and unpin instead of sliding the pinned baseline", () => {
    let state: PinState = INITIAL_PIN;
    let previous = { scrollTop: 4400, scrollHeight: 5000, clientHeight: 600 };
    for (const top of [4399.5, 4399, 4398.5]) {
      const now = { scrollTop: top, scrollHeight: 5000, clientHeight: 600 };
      state = pinReducer(state, { type: "scroll", ...now, previous });
      previous = nextScrollPosition(state.pinned, previous, now);
    }
    expect(state.pinned).toBe(false);
    expect(mountScrollTop(state)).toBe(4398.5);
    // Shrinking content while pinned still lowers the baseline to the clamped end.
    const clamped = nextScrollPosition(
      true,
      { scrollTop: 4400, scrollHeight: 5000, clientHeight: 600 },
      { scrollTop: 4300, scrollHeight: 4900, clientHeight: 600 },
    );
    expect(clamped.scrollTop).toBe(4300);
  });

  // spec: UI-042
  test("a move up is the user's unless the view sits at the very end", () => {
    const position = (scrollTop: number, scrollHeight: number, clientHeight = 600) => ({
      scrollTop,
      scrollHeight,
      clientHeight,
    });
    expect(movedUpByUser(position(5000, 5700), position(4995, 5700))).toBe(true);
    // WebKitGTK's rounded positions: -1 below at the end, 1 after a smooth scroll's first 2 px frame up.
    expect(movedUpByUser(position(12456, 13055), position(12454, 13055))).toBe(true);
    // Clamped to the end of content that shrank (WebKitGTK may report -1), or a sub-pixel move.
    expect(movedUpByUser(position(5000, 5600), position(4900, 5500))).toBe(false);
    expect(movedUpByUser(position(5000, 5600), position(4900, 5499))).toBe(false);
    expect(movedUpByUser(position(5000, 5700), position(4999.5, 5700))).toBe(false);
    // Down (content grew below a followed view, or the user scrolled down), or nothing to compare with.
    expect(movedUpByUser(position(5000, 5600), position(5100, 6000))).toBe(false);
    expect(movedUpByUser(undefined, position(1000, 6000))).toBe(false);
  });

  // spec: UI-042
  test("a view clamped to the end stays pinned though its fractional height leaves it 1 px above the end", () => {
    // WebKitGTK, a transcript 752.26 px tall (clientHeight 752) following a streaming reply whose Markdown shrank by
    // 78 px: clamped to the end, its rounded positions show it 1 px above it.
    const followed = { scrollTop: 12304, scrollHeight: 13056, clientHeight: 752 };
    const clamped = { scrollTop: 12225, scrollHeight: 12978, clientHeight: 752 };
    expect(movedUpByUser(followed, clamped)).toBe(false);
    expect(pinReducer(INITIAL_PIN, scroll(12225, 12978, 752, 12304, 13056)).pinned).toBe(true);
    // The view grew (the composer shrank) and clamped it: the same.
    expect(movedUpByUser(followed, { scrollTop: 12271, scrollHeight: 13056, clientHeight: 785 })).toBe(false);
    // The user scrolled up further than the end moved while the content shrank: unpinned.
    expect(movedUpByUser(followed, { scrollTop: 12200, scrollHeight: 12978, clientHeight: 752 })).toBe(true);
  });

  // spec: UI-042
  test("a remounted list returns to the bottom or to where the user scrolled", () => {
    expect(mountScrollTop(INITIAL_PIN)).toBeUndefined();
    let state = pinReducer(INITIAL_PIN, { type: "userScrollUp" });
    state = pinReducer(state, scroll(400, 5000, 600));
    expect(mountScrollTop(state)).toBe(400);
    state = pinReducer(state, scroll(4400, 5000, 600));
    expect(mountScrollTop(state)).toBeUndefined();
  });

  // spec: UI-042
  test("going to the end on purpose pins the view", () => {
    const up = pinReducer(INITIAL_PIN, { type: "userScrollUp" });
    expect(pinReducer(up, { type: "pin" }).pinned).toBe(true);
  });

  test("an event that changes nothing keeps the same state object", () => {
    expect(pinReducer(INITIAL_PIN, { type: "pin" })).toBe(INITIAL_PIN);
  });

  // spec: UI-191
  test("a layout scroll while pinned keeps the same state object, so streaming does not render the list again", () => {
    const pinned = pinReducer(INITIAL_PIN, scroll(4400, 5000, 600));
    expect(pinned).toBe(INITIAL_PIN);
    expect(pinReducer(pinned, scroll(1000, 5000, 600))).toBe(INITIAL_PIN);
  });

  // spec: UI-042
  test("canRepin: false keeps an unpinned view unpinned even on a small downward wobble near the bottom", () => {
    const unpinned = pinReducer(INITIAL_PIN, scroll(4375, 5000, 600, 4400));
    expect(unpinned.pinned).toBe(false);
    // Moving 5 px down within PIN_THRESHOLD_PX (32 px) stays unpinned when canRepin is false.
    const wobbled = pinReducer(unpinned, { ...scroll(4380, 5000, 600, 4375), canRepin: false });
    expect([wobbled.pinned, mountScrollTop(wobbled)]).toEqual([false, 4380]);
    // Once canRepin is true again, moving down into the threshold pins.
    const repinned = pinReducer(wobbled, { ...scroll(4390, 5000, 600, 4380), canRepin: true });
    expect(repinned.pinned).toBe(true);
  });
});

describe("programmatic scroll tracking", () => {
  // spec: UI-042
  test("delayed follow echoes from earlier writes match without clobbering newer writes, expire, and clear on input", () => {
    const scrolls = new ProgrammaticScrolls();
    scrolls.recordFollow(13_559, 611);
    scrolls.recordFollow(16_744, 641);
    // Peek does not consume so follow() and the queued scroll event both recognize the stale echo.
    expect(scrolls.hasFollow(13_559, 660)).toBe(true);
    expect(scrolls.hasFollow(15_000, 660)).toBe(false);
    expect(scrolls.matchFollow(13_559, 663)).toBe(true);
    // Consumed once matched; the newer follow write remains available.
    expect(scrolls.matchFollow(13_559, 664)).toBe(false);
    expect(scrolls.matchFollow(16_744, 680)).toBe(true);
    // Entries expire after the programmatic window.
    scrolls.recordFollow(20_000, 1000);
    expect(scrolls.hasFollow(20_000, 1600)).toBe(false);
    // Zero or negative follow offsets are ignored so scrolling to the top never matches an empty initial follow.
    scrolls.recordFollow(0, 2000);
    expect(scrolls.hasFollow(0, 2010)).toBe(false);
    // Updating an existing offset refreshes it, and history stays bounded to recent writes.
    for (let i = 1; i <= 20; i += 1) {
      scrolls.recordFollow(i * 100, 2000 + i);
    }
    scrolls.recordFollow(2000, 2025);
    expect(scrolls.hasFollow(100, 2030)).toBe(false);
    expect(scrolls.hasFollow(2000, 2030)).toBe(true);
    // Clearing follows on touch/pointer leaves pending unpinned adjust writes intact.
    scrolls.recordFollow(21_000, 2000);
    scrolls.recordAdjust(1200, 2000);
    scrolls.recordAdjust(1450, 2010);
    scrolls.clearFollows();
    expect(scrolls.hasFollow(21_000, 2020)).toBe(false);
    expect(scrolls.matchAdjust(1200, 2025)).toBe(true);
    expect(scrolls.matchAdjust(1450, 2030)).toBe(true);
    expect(scrolls.matchAdjust(1450, 2035)).toBe(false);
    // Full clear removes both kinds.
    scrolls.recordFollow(22_000, 3000);
    scrolls.recordAdjust(1600, 3000);
    scrolls.clear();
    expect(scrolls.hasFollow(22_000, 3010)).toBe(false);
    expect(scrolls.matchAdjust(1600, 3010)).toBe(false);
  });
});

describe("touch scroll guard", () => {
  // spec: UI-042
  test("upward touch drag suppresses re-pinning through thumb-lift wobble and post-lift grace; deliberate down drag allows it", () => {
    const guard = new TouchScrollGuard();
    expect([guard.holding(), guard.canRepin(0)]).toEqual([false, true]);
    guard.start(300);
    expect(guard.holding()).toBe(true);
    // Drag finger down (scroll transcript up) 30 px.
    expect(guard.move(330)).toBe("up");
    expect(guard.canRepin(120)).toBe(false);
    // Small 4 px thumb-lift wobble back upward stays suppressed.
    expect(guard.move(326)).toBe("none");
    expect(guard.canRepin(130)).toBe(false);
    // Lifting starts a short post-lift grace period.
    guard.end(140);
    expect([guard.holding(), guard.canRepin(200), guard.canRepin(340)]).toEqual([false, false, true]);

    // Reversing deliberately downward (>= 16 px) within the same touch allows re-pinning immediately.
    guard.start(300);
    expect(guard.move(330)).toBe("up");
    expect(guard.move(312)).toBe("down");
    expect(guard.canRepin(520)).toBe(true);
    guard.end(530);
    expect(guard.canRepin(540)).toBe(true);

    // A new deliberate downward drag during post-lift grace clears grace immediately.
    guard.start(300);
    guard.move(320);
    guard.end(720);
    expect(guard.canRepin(740)).toBe(false);
    guard.start(320);
    expect(guard.move(300)).toBe("down");
    expect(guard.canRepin(760)).toBe(true);
    guard.end(770);

    // Scroll-detected upward move during a touch (e.g. when small touchmove was filtered) also guards against wobble.
    guard.start(300);
    guard.noteScrolledUp();
    expect(guard.canRepin(910)).toBe(false);
    guard.end(920);
    expect(guard.canRepin(980)).toBe(false);
    guard.clear();
    expect(guard.canRepin(980)).toBe(true);

    // A plain tap without upward drag never suppresses re-pinning; undefined Y moves are ignored safely.
    guard.start(undefined);
    expect(guard.move(undefined)).toBe("none");
    expect(guard.move(300)).toBe("none");
    expect(guard.move(300)).toBe("none");
    guard.end(1250);
    expect([guard.holding(), guard.canRepin(1250)]).toEqual([false, true]);
  });
});

describe("keys", () => {
  // spec: UI-042, UI-095
  test("scroll-up keys unpin; paging keys scroll the transcript itself", () => {
    expect(["ArrowUp", "PageUp", "Home"].map(isScrollUpKey)).toEqual([true, true, true]);
    expect(["ArrowDown", "End", "k"].map(isScrollUpKey)).toEqual([false, false, false]);
    expect(keyScrollTop("PageUp", 1000, 600, 5000)).toBe(432);
    expect(keyScrollTop("PageDown", 4200, 600, 5000)).toBe(4400);
    expect(keyScrollTop("Home", 1000, 600, 5000)).toBe(0);
    expect(keyScrollTop("End", 0, 600, 5000)).toBe(4400);
    expect(keyScrollTop("a", 0, 600, 5000)).toBeUndefined();
  });

  // spec: UI-095
  test("navigation commands move between messages and stay in range", () => {
    expect(navTarget("nav.next", undefined, 10)).toBe(9);
    expect(navTarget("nav.prev", 5, 10)).toBe(4);
    expect(navTarget("nav.next", 9, 10)).toBe(9);
    expect(navTarget("nav.prev", 0, 10)).toBe(0);
    expect(navTarget("nav.top", 5, 10)).toBe(0);
    expect(navTarget("nav.bottom", 0, 10)).toBe(9);
    expect(navTarget("nav.next", undefined, 0)).toBe(-1);
  });

  // spec: UI-370
  test("j/k page through an item taller than the viewport, then move; an item that fits moves at once", () => {
    // A 600 px viewport: steps of 240 px, the last one up to the edge plus 16 px.
    expect(pagerScroll(1, { top: -100, bottom: 1500 }, 600)).toBe(240);
    expect(pagerScroll(1, { top: -900, bottom: 700 }, 600)).toBe(116);
    // An item that fits moves at once, even with its end out of view.
    expect(pagerScroll(1, { top: 550, bottom: 650 }, 600)).toBeUndefined();
    expect(pagerScroll(1, { top: -1000, bottom: 600 }, 600)).toBeUndefined();
    expect(pagerScroll(1, { top: 100, bottom: 400 }, 600)).toBeUndefined();
    // Out of view below: not paged (the move goes on as before).
    expect(pagerScroll(1, { top: 700, bottom: 2000 }, 600)).toBeUndefined();
    expect(pagerScroll(-1, { top: -1000, bottom: 500 }, 600)).toBe(-240);
    expect(pagerScroll(-1, { top: -50, bottom: 1000 }, 600)).toBe(-66);
    expect(pagerScroll(-1, { top: 0, bottom: 1000 }, 600)).toBeUndefined();
    expect(pagerScroll(-1, { top: -2000, bottom: -100 }, 600)).toBeUndefined();
    // Arriving on a tall item: its top going down, its end going up; nothing when that edge shows; items that fit
    // scroll into view as before.
    expect(arrivalScroll(1, { top: 500, bottom: 2000 }, 600)).toBe(0);
    expect(arrivalScroll(1, { top: 650, bottom: 2000 }, 600)).toBe(650);
    expect(arrivalScroll(-1, { top: -2000, bottom: 100 }, 600)).toBe(0);
    expect(arrivalScroll(-1, { top: -2000, bottom: -40 }, 600)).toBe(-640);
    expect(arrivalScroll(1, { top: 550, bottom: 700 }, 600)).toBeUndefined();
  });

  // spec: UI-371
  test("half pages scroll within the content; the focus moves only when its item left the view", () => {
    expect(halfPageScrollTop(1, 1000, 600, 5000)).toBe(1300);
    expect(halfPageScrollTop(1, 4300, 600, 5000)).toBe(4400);
    expect(halfPageScrollTop(-1, 200, 600, 5000)).toBe(0);
    const items = [0, 1, 2, 3, 4].map((index) => ({ start: index * 400, end: index * 400 + 400 }));
    expect(refocusAfterScroll(1, items, 700, 600)).toBeUndefined();
    expect(refocusAfterScroll(1, items, 800, 600)).toBe(2);
    expect(refocusAfterScroll(4, items, 0, 600)).toBe(0);
    expect(refocusAfterScroll(undefined, items, 800, 600)).toBeUndefined();
  });
});
