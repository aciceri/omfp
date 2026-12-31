/** The page keeps its size under a pinch on a touch screen. */
import { afterEach, expect, test } from "bun:test";
import { phone } from "./phone.ts";
import { JOURNEY_MS, start, stopJourneys } from "./support.ts";

afterEach(stopJourneys);

// spec: UI-1885
test(
  "a pinch does not zoom the page, also in a browser that ignores the viewport's limits",
  async () => {
    const journey = await start("zoom", { folders: ["alpha"] });
    const screen = await phone(journey, 390, { mobile: true });
    try {
      expect(await screen.pinch()).toBe(1);
      // Safari takes no zoom limits from the viewport meta: the style alone must hold there. On an empty page, where
      // no view of the app takes the fingers.
      await journey.session.execute(`
        document.querySelector("meta[name=viewport]").content="width=device-width, initial-scale=1, maximum-scale=5";
        document.body.textContent="";
      `);
      expect(await screen.pinch()).toBe(1);
      // The pinch itself works: without the style the page zooms.
      await journey.session.execute(`document.documentElement.style.touchAction="auto";`);
      expect(await screen.pinch()).toBeGreaterThan(1.5);
    } finally {
      screen.close();
    }
  },
  JOURNEY_MS,
);
