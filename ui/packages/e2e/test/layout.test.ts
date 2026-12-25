// The frame at narrow and phone widths (UI-200..UI-205): the narrow strip with its drawer, and the phone's one area at
// a time with its bottom bar of areas and the mode line.

import { afterEach, expect, test } from "bun:test";
import { phone } from "./phone.ts";
import { JOURNEY_MS, start, stopJourneys } from "./support.ts";

afterEach(stopJourneys);

test(
  "narrow: the left column folds into a strip whose toggle opens it as a drawer; Escape closes it",
  async () => {
    const journey = await start("narrow", { folders: ["alpha"], size: { width: 900, height: 1000 } });
    await journey.element("[data-testid=app][data-layout=narrow]");
    await journey.element("[data-testid=left-strip]");
    await journey.click("[data-testid=left-toggle]");
    await journey.element("[data-testid=left-column][data-open]");
    await journey.screenshot("drawer");
    await journey.keys("\uE00C");
    await journey.gone("[data-testid=left-column][data-open]");
  },
  JOURNEY_MS,
);

test(
  "phone: one area at a time, switched from the bottom bar; the mode bar sits on top",
  async () => {
    const journey = await start("phone", { folders: ["alpha"], size: { width: 390, height: 844 } });
    await journey.element("[data-testid=app][data-layout=mobile]");
    await journey.element("[data-testid=area-bar]");
    await journey.element("[data-testid=mode-bar]");
    const thread = await journey.call<{ id: string }>("threads.create", {
      workspace: { id: await journey.workspaceId("alpha") },
      prompt: "hello phone",
    });
    await journey.click("[data-testid=area-button][data-area=threads]");
    await journey.element("[data-testid=left-column][data-open]");
    await journey.screenshot("threads");
    await journey.click(`[data-testid=thread-row][data-thread-id="${thread.id}"]`);
    await journey.gone("[data-testid=left-column][data-open]");
    await journey.element("[data-testid=message]", "you said hello phone");
    // The mode bar is the top row, the area bar the bottom one, and nothing scrolls sideways.
    const fits = await journey.until(
      "the mode bar on top, the area bar at the bottom, nothing wider than the window",
      `(() => {
        const mode = document.querySelector('[data-testid=mode-bar]').getBoundingClientRect();
        const bar = document.querySelector('[data-testid=area-bar]').getBoundingClientRect();
        return mode.top <= 1 && bar.bottom >= innerHeight - 1 && document.documentElement.scrollWidth <= innerWidth;
      })()`,
    );
    expect(fits).toBe(true);
    await journey.screenshot("chat");
  },
  JOURNEY_MS,
);

// spec: UI-1865
test(
  "phone: above an iPhone's keyboard, over a page that keeps its height, a new thread's composer stays whole",
  async () => {
    const journey = await start("phone-keyboard", { folders: ["alpha"], size: { width: 500, height: 844 } });
    const touch = await phone(journey, 402, { mobile: true, height: 654 });
    try {
      await journey.click("[data-testid=area-button][data-area=threads]");
      await journey.click("[data-testid=add-thread]");
      await journey.element("[data-testid=draft-empty]");
      const whole = await journey.session.execute(`
        // As the visual viewport has it on an iPhone 17 Pro.
        document.documentElement.style.setProperty("--vvh", "363px");
        const at = (css) => document.querySelector(css).getBoundingClientRect();
        return at("[data-testid=draft-thread-view] .omfp-compose").bottom <= at("[data-testid=area-bar]").top;`);
      expect(whole).toBe(true);
      await journey.screenshot("draft");
    } finally {
      touch.close();
    }
  },
  JOURNEY_MS,
);
