import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { followVisualViewport, scrollsFor } from "../../src/frame/visual-viewport.ts";

/** iOS's visual viewport: the test opens a keyboard, zooms and pans it. */
class Viewport extends EventTarget {
  height = 654;
  offsetTop = 0;
  scale = 1;
}

const vvh = () => document.documentElement.style.getPropertyValue("--vvh");

/** An element with `room` px to scroll, scrolled `top` px down. */
function area(room: number, top: number, overflowY = "auto"): HTMLElement {
  const element = document.createElement("div");
  element.style.overflowY = overflowY;
  Object.defineProperties(element, {
    clientHeight: { value: 100 },
    scrollHeight: { value: 100 + room },
    scrollTop: { value: top },
  });
  return element;
}

describe("the app in the visual viewport", () => {
  let viewport: Viewport;
  let stop: () => void;
  let scrollTo: ReturnType<typeof spyOn<typeof window, "scrollTo">>;

  beforeEach(() => {
    viewport = new Viewport();
    // As iOS does: the page moves, and with it the visual viewport's offset.
    scrollTo = spyOn(window, "scrollTo").mockImplementation(() => {
      viewport.offsetTop = 0;
    });
    stop = followVisualViewport(viewport as unknown as VisualViewport);
  });

  afterEach(() => {
    stop();
    scrollTo.mockRestore();
    document.body.replaceChildren();
  });

  /** A one-finger drag from the middle of `target` by `x`, `y`; whether the page was kept from following it. */
  const drag = (target: Element, x: number, y: number, held = 0): boolean => {
    const send = (type: string, dx: number, dy: number, at: number) => {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperties(event, {
        touches: { value: [{ clientX: 200 + dx, clientY: 200 + dy }] },
        timeStamp: { value: at },
      });
      target.dispatchEvent(event);
      return event.defaultPrevented;
    };
    send("touchstart", 0, 0, 1000);
    const first = send("touchmove", x / 2, y / 2, 1010 + held);
    expect(send("touchmove", x, y, 1020 + held)).toBe(first);
    return first;
  };

  // spec: UI-1863
  test("iOS pans the page to the field above its keyboard: the app takes the height seen and the page goes back", () => {
    expect([vvh(), scrollTo.mock.calls.length]).toEqual(["654px", 0]);
    viewport.height = 363;
    viewport.offsetTop = 291;
    viewport.dispatchEvent(new Event("resize"));
    expect([vvh(), viewport.offsetTop]).toEqual(["363px", 0]);
    // It may pan later than it resizes.
    viewport.offsetTop = 120;
    viewport.dispatchEvent(new Event("scroll"));
    expect([viewport.offsetTop, scrollTo.mock.calls]).toEqual([
      0,
      [
        [0, 0],
        [0, 0],
      ],
    ]);
  });

  // spec: UI-1863
  test("zoomed in, the app keeps its height and the user pans it", () => {
    Object.assign(viewport, { scale: 2, height: 327, offsetTop: 200 });
    viewport.dispatchEvent(new Event("resize"));
    viewport.dispatchEvent(new Event("scroll"));
    expect([vvh(), viewport.offsetTop, scrollTo.mock.calls.length]).toEqual(["654px", 200, 0]);
    document.body.append(area(0, 0));
    expect(drag(document.body.children[0] as Element, 0, -80)).toBe(false);
  });

  // spec: UI-1864
  test("a drag no scroll area takes holds the page; the areas' own, sideways and caret drags pass", () => {
    const middle = area(500, 200);
    const end = area(500, 500);
    const field = document.createElement("textarea");
    const range = Object.assign(document.createElement("input"), { type: "range" });
    document.body.append(middle, end, field, range);
    expect([drag(document.body, 0, -80), drag(document.body, 0, 80)]).toEqual([true, true]);
    expect([drag(middle, 0, -80), drag(middle, 0, 80)]).toEqual([false, false]);
    expect([drag(end, 0, -80), drag(end, 0, 80)]).toEqual([true, false]);
    expect([drag(document.body, 80, 10), drag(range, 0, 80)]).toEqual([false, false]);
    expect([drag(field, 0, 80), drag(field, 0, 80, 500)]).toEqual([true, false]);
  });

  test("following ends: the height and the listeners go", () => {
    stop();
    viewport.offsetTop = 291;
    viewport.dispatchEvent(new Event("resize"));
    expect([vvh(), viewport.offsetTop, drag(document.body, 0, -80)]).toEqual(["", 291, false]);
  });
});

// spec: UI-1864
test("a drag passes through nested areas to one with room, and none that only clips", () => {
  const outer = area(500, 200);
  const code = area(0, 0);
  const clipped = area(500, 200, "hidden");
  const inner = document.createElement("span");
  code.append(inner);
  outer.append(code);
  document.body.append(outer, clipped);
  expect([scrollsFor(inner, 10), scrollsFor(inner, -10), scrollsFor(clipped, 10)]).toEqual([true, true, false]);
  document.body.replaceChildren();
});
