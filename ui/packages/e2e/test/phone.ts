/** UI-1754, UI-1756, UI-1762, UI-1885. Run touch journeys and capture the phone viewport after the dialog settles. */
import { expect } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Cdp } from "../../browser/src/cdp.ts";
import type { Journey } from "../src/journey.ts";

/** Emulate a touch pointer at the exact CSS width; an outer window resize can hit Chromium's minimum width. */
export async function phone(
  journey: Journey,
  width: number,
  { mobile = false, height = 800 }: { readonly mobile?: boolean; readonly height?: number } = {},
) {
  const [port, path] = readFileSync(join(journey.dir, "profile", "DevToolsActivePort"), "utf8").split("\n");
  if (!port || !path) throw new Error("Chromium did not publish its DevTools endpoint");
  const cdp = await Cdp.connect(`ws://127.0.0.1:${port}${path}`);
  try {
    const { targetInfos } = await cdp.send<{ targetInfos: { targetId: string; type: string; url: string }[] }>(
      "Target.getTargets",
    );
    const current = await journey.session.activeTarget();
    const target = targetInfos.find(({ type, targetId }) => type === "page" && targetId === current);
    if (!target) throw new Error("No matching Chromium target for the active tab");
    const { sessionId } = await cdp.send<{ sessionId: string }>("Target.attachToTarget", {
      targetId: target.targetId,
      flatten: true,
    });
    await cdp.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile }, sessionId);
    await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true }, sessionId);
    await journey.element("[data-testid=app][data-layout=mobile], [data-testid=token-screen]");
    expect(await journey.session.execute("return [innerWidth, matchMedia('(pointer: coarse)').matches];")).toEqual([
      width,
      true,
    ]);
    return {
      close: () => cdp.close(),
      /** Spreads two fingers over the middle of the page, and says how far the page then is zoomed in. */
      async pinch(): Promise<unknown> {
        // On headless Linux synthesizePinchGesture can finish without zooming even an unrestricted page.
        // Move the same two contacts apart on both platforms, keeping them inside the emulated viewport.
        const fingers = (radius: number) => [
          { x: width * (0.5 - radius), y: height / 2, id: 0 },
          { x: width * (0.5 + radius), y: height / 2, id: 1 },
        ];
        await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: fingers(0.1) }, sessionId);
        for (const radius of [0.15, 0.2, 0.25, 0.3, 0.35]) {
          await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: fingers(radius) }, sessionId);
        }
        await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }, sessionId);
        return journey.session.execute("return visualViewport.scale;");
      },
      async tap(css: string, label?: string, gesture: "tap" | "swipe" = "tap") {
        const element = await journey.element(css, label);
        // A newly opened list can have its final bounds before Chromium routes touches to it.
        // Wait for a hit on the chosen element or a child. Dispatch the gesture only once.
        const point = await journey.session.executeAsync(
          `
          const [el, finish]=arguments;
          el.scrollIntoView({block:"center",inline:"center",behavior:"instant"});
          const deadline=performance.now()+2000;
          requestAnimationFrame(function locate(){
            const {left,width,top,height}=el.getBoundingClientRect();
            const x=left+width/2,y=top+height/2;
            if (width>0 && height>0 && el.contains(document.elementFromPoint(x,y))) return finish([x,y]);
            if (!el.isConnected || performance.now()>=deadline) return finish(null);
            requestAnimationFrame(locate);
          });
        `,
          [journey.session.reference(element)],
        );
        if (point === null)
          throw new Error(`The touch target for ${css} is obscured or offscreen, or has disappeared. No tap was sent.`);
        const [x, y]: readonly unknown[] = Array.isArray(point) ? point : [];
        if (typeof x !== "number" || typeof y !== "number" || !(x >= 0 && x < width && y >= 0 && y < height)) {
          throw new Error(`Chromium returned invalid coordinates for ${css}. No tap was sent.`);
        }
        await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] }, sessionId);
        if (gesture === "swipe") {
          for (const distance of [30, 60, 90])
            await cdp.send(
              "Input.dispatchTouchEvent",
              { type: "touchMove", touchPoints: [{ x: x + distance, y }] },
              sessionId,
            );
        }
        await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }, sessionId);
      },
    };
  } catch (error) {
    cdp.close();
    throw error;
  }
}
