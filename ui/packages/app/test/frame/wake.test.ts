/** L1 tests of what makes a window ask whether its connection still lives. */

import { describe, expect, test } from "bun:test";
import { onWake } from "../../src/frame/wake.ts";

describe("onWake", () => {
  // spec: UI-1850, UI-2118
  test("returning to one native server tab checks only its socket and stops with that page", () => {
    const mac = new EventTarget();
    const dune = new EventTarget();
    const document = new EventTarget() as Document;
    const wakes: string[] = [];
    const stopMac = onWake({ window: mac, document }, () => wakes.push("mac"));
    const stopDune = onWake({ window: dune, document }, () => wakes.push("dune"));
    dune.dispatchEvent(new Event("omfp-shown"));
    mac.dispatchEvent(new Event("omfp-shown"));
    stopDune();
    dune.dispatchEvent(new Event("omfp-shown"));
    stopMac();
    expect(wakes).toEqual(["dune", "mac"]);
  });

  // spec: UI-1850
  test("a window wakes when it is shown, restored or online, not when it is hidden, until it stops listening", () => {
    const window = new EventTarget();
    let visibilityState = "visible";
    const document = Object.defineProperty(new EventTarget(), "visibilityState", { get: () => visibilityState });
    let wakes = 0;
    const stop = onWake({ window, document: document as Document }, () => {
      wakes += 1;
    });
    const show = (state: string) => {
      visibilityState = state;
      document.dispatchEvent(new Event("visibilitychange"));
    };

    show("hidden");
    expect(wakes).toBe(0);
    show("visible");
    expect(wakes).toBe(1);
    window.dispatchEvent(new Event("pageshow"));
    expect(wakes).toBe(2);
    window.dispatchEvent(new Event("online"));
    expect(wakes).toBe(3);

    stop();
    show("visible");
    window.dispatchEvent(new Event("pageshow"));
    window.dispatchEvent(new Event("online"));
    expect(wakes).toBe(3);
  });
});
