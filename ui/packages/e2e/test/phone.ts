/** UI-1754, UI-1756. Run touch journeys and capture the phone viewport after the dialog settles. */
import { expect } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Cdp } from "../../browser/src/cdp.ts";
import type { Journey } from "../src/journey.ts";

/** Emulate a touch pointer at the exact CSS width; an outer window resize can hit Chromium's minimum width. */
export async function phone(journey: Journey, width: number, mobile = false) {
  const [port, path] = readFileSync(join(journey.dir, "profile", "DevToolsActivePort"), "utf8").split("\n");
  if (!port || !path) throw new Error("Chromium did not publish its DevTools endpoint");
  const cdp = await Cdp.connect(`ws://127.0.0.1:${port}${path}`);
  try {
    const { targetInfos } = await cdp.send<{ targetInfos: { targetId: string; type: string; url: string }[] }>(
      "Target.getTargets",
    );
    const origin = await journey.session.execute("return location.origin");
    const target = targetInfos.find(({ type, url }) => type === "page" && url.startsWith(`${origin}/`));
    if (!target) throw new Error("No Chromium target is showing the journey");
    const { sessionId } = await cdp.send<{ sessionId: string }>("Target.attachToTarget", {
      targetId: target.targetId,
      flatten: true,
    });
    await cdp.send(
      "Emulation.setDeviceMetricsOverride",
      { width, height: 800, deviceScaleFactor: 1, mobile },
      sessionId,
    );
    await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true }, sessionId);
    await journey.element("[data-testid=app][data-layout=mobile], [data-testid=token-screen]");
    expect(await journey.session.execute("return [innerWidth, matchMedia('(pointer: coarse)').matches];")).toEqual([
      width,
      true,
    ]);
    return {
      close: () => cdp.close(),
      async tap(css: string, label?: string) {
        const element = await journey.element(css, label);
        const point = await journey.session.executeAsync(
          `
          const [el, finish]=arguments;
          el.scrollIntoView({block:"center",inline:"center",behavior:"instant"});
          requestAnimationFrame(()=>requestAnimationFrame(()=>{
            const {left,width,top,height}=el.getBoundingClientRect();
            const x=left+width/2,y=top+height/2;
            finish(el.contains(document.elementFromPoint(x,y)) ? {x,y}:null);
          }));
        `,
          [journey.session.reference(element)],
        );
        if (!point) throw new Error(`The touch target for ${css} is obscured or offscreen.`);
        await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] }, sessionId);
        await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }, sessionId);
      },
    };
  } catch (error) {
    cdp.close();
    throw error;
  }
}
