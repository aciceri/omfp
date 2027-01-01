import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { followVisualViewport, iphoneScreen, keyboardState, scrollsFor } from "../../src/frame/visual-viewport.ts";

/** iOS's visual viewport: the test opens a keyboard, zooms and pans it. */
class Viewport extends EventTarget {
  height = 654;
  offsetTop = 0;
  scale = 1;
}

const vvh = () => document.documentElement.style.getPropertyValue("--vvh");
/** Whether the styles keep the page from following a finger. */
const still = () => document.documentElement.hasAttribute("data-still");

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

  /** Sends `target` a touch event with its fingers `dx`, `dy` from where the first went down; whether it was prevented. */
  const touch = (target: Element, type: string, fingers: readonly (readonly [number, number])[], at = 1000) => {
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperties(event, {
      touches: { value: fingers.map(([dx, dy]) => ({ clientX: 200 + dx, clientY: 200 + dy })) },
      timeStamp: { value: at },
    });
    target.dispatchEvent(event);
    return event.defaultPrevented;
  };

  /** A one-finger drag from the middle of `target` by `x`, `y`; whether the page was kept from following it. */
  const drag = (target: Element, x: number, y: number, held = 0): boolean => {
    touch(target, "touchstart", [[0, 0]]);
    const first = touch(target, "touchmove", [[x / 2, y / 2]], 1010 + held);
    expect(touch(target, "touchmove", [[x, y]], 1020 + held)).toBe(first);
    return first;
  };

  /** iOS's keyboard comes up over the lower part of the page. */
  const openKeyboard = () => {
    viewport.height = 363;
    viewport.dispatchEvent(new Event("resize"));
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
    expect([still(), drag(document.body.children[0] as Element, 0, -80)]).toEqual([false, false]);
  });

  // spec: UI-1864
  test("the styles keep the page still: without a keyboard over it, no drag is taken from the browser", () => {
    const end = area(500, 500);
    document.body.append(end);
    expect([still(), drag(document.body, 0, -80), drag(document.body, 0, 80), drag(end, 0, -80)]).toEqual([
      true,
      false,
      false,
      false,
    ]);
  });

  // spec: UI-1864
  test("behind a keyboard, a drag no scroll area takes holds the page; the areas' own, sideways and caret drags pass", () => {
    const middle = area(500, 200);
    const end = area(500, 500);
    const field = document.createElement("textarea");
    const range = Object.assign(document.createElement("input"), { type: "range" });
    document.body.append(middle, end, field, range);
    openKeyboard();
    expect([drag(document.body, 0, -80), drag(document.body, 0, 80)]).toEqual([true, true]);
    expect([drag(middle, 0, -80), drag(middle, 0, 80)]).toEqual([false, false]);
    expect([drag(end, 0, -80), drag(end, 0, 80)]).toEqual([true, false]);
    expect([drag(document.body, 80, 10), drag(range, 0, 80)]).toEqual([false, false]);
    expect([drag(field, 0, 80), drag(field, 0, 80, 500)]).toEqual([true, false]);
  });

  // spec: UI-1864, UI-2197
  test("behind a keyboard, the handles of words selected in a field move with the finger", () => {
    const field = Object.assign(document.createElement("textarea"), { value: "some words" });
    document.body.append(field);
    openKeyboard();
    field.setSelectionRange(0, 4);
    expect(drag(field, 0, 80)).toBe(false);
    field.setSelectionRange(4, 4);
    expect(drag(field, 0, 80)).toBe(true);
  });

  describe("a finger at rest", () => {
    /** What React Aria does behind a dialog: no finger moves the page. */
    const lock = (event: Event) => event.preventDefault();
    const capture = { capture: true, passive: false };

    beforeEach(() => {
      document.addEventListener("touchmove", lock, capture);
      openKeyboard();
    });

    afterEach(() => document.removeEventListener("touchmove", lock, capture));

    // spec: UI-2197
    test("drifts unheard, so nothing on the page cancels its tap or its long press", () => {
      for (const target of ["p", "textarea", "button"].map((name) => document.createElement(name))) {
        document.body.append(target);
        touch(target, "touchstart", [[0, 0]]);
        const drift = [
          [0, 0.3],
          [2, -4],
          [-5, 3],
        ] as const;
        expect(drift.map((finger) => touch(target, "touchmove", [finger]))).toEqual([false, false, false]);
        // Once it left, it drags: also on its way back.
        expect([touch(target, "touchmove", [[0, 40]]), touch(target, "touchmove", [[0, 2]])]).toEqual([true, true]);
      }
    });

    // spec: UI-2197
    test("is one finger: the first move of two is the page's", () => {
      const fingers = [
        [0, 0],
        [0, 60],
      ] as const;
      touch(document.body, "touchstart", [fingers[0]]);
      touch(document.body, "touchstart", fingers);
      expect(touch(document.body, "touchmove", fingers)).toBe(true);
    });
  });

  // spec: UI-1867
  test("an open keyboard is marked while a field of the app has the focus, until it closes", async () => {
    const root = document.documentElement;
    Object.defineProperty(root, "clientHeight", { configurable: true, value: 654 });
    const app = Object.assign(document.createElement("div"), { className: "omfp-app" });
    const field = document.createElement("textarea");
    const outside = document.createElement("input");
    app.append(field);
    document.body.append(app, outside);
    const keyboard = (height: number) => {
      viewport.height = height;
      viewport.dispatchEvent(new Event("resize"));
      return root.getAttribute("data-keyboard");
    };
    try {
      expect(keyboard(363)).toBeNull();
      field.focus();
      expect(keyboard(363)).toBe("open");
      expect(keyboard(654)).toBeNull();
      // A dialog's field, such as the palette's: the bars behind it stay as they are.
      keyboard(363);
      outside.focus();
      expect(root.getAttribute("data-keyboard")).toBeNull();
      // The focus goes first, the keyboard later: the app keeps its shape in between.
      field.focus();
      expect(root.getAttribute("data-keyboard")).toBe("open");
      field.blur();
      expect(root.getAttribute("data-keyboard")).toBe("open");
      await Bun.sleep(550);
      expect(root.getAttribute("data-keyboard")).toBeNull();
    } finally {
      Reflect.deleteProperty(root, "clientHeight");
    }
  });

  test("following ends: the height and the listeners go", () => {
    stop();
    viewport.offsetTop = 291;
    viewport.dispatchEvent(new Event("resize"));
    expect([vvh(), viewport.offsetTop, still(), drag(document.body, 0, -80)]).toEqual(["", 291, false, false]);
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

describe("the keyboard's state", () => {
  const reading = { height: 363, full: 654, editing: true, ios: { screen: 874, held: "portrait" } } as const;

  // spec: UI-1867
  test("a keyboard takes far more of the height than a browser's bars, and types into a field", () => {
    expect(keyboardState(reading)).toEqual(["open"]);
    expect(keyboardState({ ...reading, ios: undefined })).toEqual(["open"]);
    expect(keyboardState({ ...reading, editing: false })).toEqual([]);
    expect(keyboardState({ ...reading, height: 585 })).toEqual([]);
  });

  // spec: UI-1867
  test("iOS's bar of field arrows covers the app where the visual viewport reaches down to the keyboard", () => {
    // An iPhone 17 Pro: a web view that counts the bar, then the browser that does not.
    expect(keyboardState({ ...reading, height: 409, full: 778 })).toEqual(["open"]);
    expect(keyboardState({ ...reading, height: 483, full: 812 })).toEqual(["open", "covered"]);
    expect(keyboardState({ ...reading, height: 483, full: 812, ios: undefined })).toEqual(["open"]);
  });

  // spec: UI-1867, UI-2113
  test("the bar of field arrows is an iPhone's: an iPad has none, whichever way it is held", () => {
    expect(iphoneScreen({ width: 402, height: 874 }, true)).toEqual({ screen: 874, held: "portrait" });
    expect(iphoneScreen({ width: 402, height: 874 }, false)).toEqual({ screen: 402, held: "landscape" });
    // An iPad mini, then an 11-inch iPad Pro whose keyboard leaves 838 px.
    expect(iphoneScreen({ width: 744, height: 1133 }, true)).toBeUndefined();
    const ios = iphoneScreen({ width: 834, height: 1210 }, true);
    expect(keyboardState({ ...reading, height: 838, full: 1158, ios })).toEqual(["open"]);
  });

  // spec: UI-1868
  test("held sideways, the keyboard leaves room for the composer alone", () => {
    const ios = { screen: 402, held: "landscape" } as const;
    expect(keyboardState({ ...reading, height: 126, full: 382, ios })).toEqual(["open", "tight"]);
    expect(keyboardState({ ...reading, height: 195, full: 382, ios })).toEqual(["open", "tight", "covered"]);
  });
});
