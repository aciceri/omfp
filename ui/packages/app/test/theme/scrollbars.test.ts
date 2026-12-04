/**
 * L2: the scrollbar kind on `<html>` (UI-1163). happy-dom lays nothing out, so each test gives elements the box sizes a
 * browser with classic or overlay scrollbars would.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { markScrollbars, SCROLLBARS_ATTRIBUTE, scrollbarKind } from "../../src/theme/scrollbars.ts";

const prototype = HTMLElement.prototype;
const saved = {
  offsetWidth: Object.getOwnPropertyDescriptor(prototype, "offsetWidth"),
  clientWidth: Object.getOwnPropertyDescriptor(prototype, "clientWidth"),
};

/** Lays out every element like an engine whose scrollbars take `gutter` pixels beside the content. */
function layOut(gutter: number): void {
  Object.defineProperty(prototype, "offsetWidth", { configurable: true, get: () => 100 });
  Object.defineProperty(prototype, "clientWidth", { configurable: true, get: () => 100 - gutter });
}

afterEach(() => {
  for (const [name, descriptor] of Object.entries(saved)) {
    if (descriptor === undefined) {
      Reflect.deleteProperty(prototype, name);
    } else {
      Object.defineProperty(prototype, name, descriptor);
    }
  }
  document.documentElement.removeAttribute(SCROLLBARS_ATTRIBUTE);
});

describe("scrollbar kind", () => {
  // spec: UI-1163
  test("scrollbars that take room beside the content are classic, those that take none overlay", () => {
    expect([scrollbarKind(15), scrollbarKind(1), scrollbarKind(0)]).toEqual(["classic", "classic", "overlay"]);
  });

  // spec: UI-1163
  test.each([
    [15, "classic"],
    [0, "overlay"],
  ] as const)("a gutter of %i px marks <html> %s, and the probe is gone", (gutter, kind) => {
    layOut(gutter);
    const root = document.documentElement;
    const children = document.body.childElementCount;
    expect(markScrollbars(root)).toBe(kind);
    expect(root.getAttribute(SCROLLBARS_ATTRIBUTE)).toBe(kind);
    expect(document.body.childElementCount).toBe(children);
  });

  // spec: UI-1163
  test("the probe is measured without the kit's styling: the attribute is off while it is measured", () => {
    const root = document.documentElement;
    root.setAttribute(SCROLLBARS_ATTRIBUTE, "classic");
    const seen: (string | null)[] = [];
    Object.defineProperty(prototype, "offsetWidth", {
      configurable: true,
      get: () => {
        seen.push(root.getAttribute(SCROLLBARS_ATTRIBUTE));
        return 100;
      },
    });
    Object.defineProperty(prototype, "clientWidth", { configurable: true, get: () => 100 });
    expect(markScrollbars(root)).toBe("overlay");
    expect(seen).toEqual([null]);
  });
});
