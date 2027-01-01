// The frame at narrow and phone widths (UI-200..UI-205): the narrow strip with its drawer, and the phone's one area at
// a time with its bottom bar of areas and the mode line.

import { afterEach, expect, test } from "bun:test";
import { initFile, JOURNEY_MS, start, stopJourneys } from "./support.ts";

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

// spec: UI-1732
test.each([
  ["desktop", 1400],
  ["phone", 390],
] as const)(
  "standalone on a %s: the view fills the window, and the : line lies over it only while open",
  async (name, width) => {
    const journey = await start(`standalone-${name}`, {
      size: { width, height: 800 },
      home: {
        "alpha/.omfp/init.ts": initFile(`
  ctx.widgets.define("board", "../board.tsx");
  ctx.views.define("board", { title: "Board", layout: "./widgets/board" });`),
        "alpha/board.tsx": `export default function Board() {
  return <div style={{ position: "relative", zIndex: 99, flex: 1, height: "100%", background: "white" }}><p>The board</p></div>;
}`,
      },
    });
    const fills = (what: string) =>
      journey.until(
        what,
        `(() => {
          const view = document.querySelector('[data-testid=view][data-view=board]').getBoundingClientRect();
          return view.top === 0 && view.left === 0 && view.right === innerWidth && view.bottom === innerHeight;
        })()`,
      );
    await journey.session.navigate(`${journey.origin}/app/alpha/board?standalone=1`);
    await journey.element('[data-testid=view][data-view="board"] p', "The board");
    expect(await fills("the view filling the window")).toBe(true);
    const shown = `return document.querySelector('[data-testid=standalone-line]').getBoundingClientRect().height > 0;`;
    expect(await journey.session.execute(shown)).toBe(false);
    await journey.screenshot("view");
    await journey.keys(":");
    await journey.element("[data-testid=command-line-input]");
    expect(await journey.session.execute(shown)).toBe(true);
    expect(await fills("the view not moved by the : line")).toBe(true);
    // The widget's own z-index does not cover the line.
    const onTop = `
const input = document.querySelector('[data-testid=command-line-input]');
const box = input.getBoundingClientRect();
return document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2) === input;`;
    expect(await journey.session.execute(onTop)).toBe(true);
    await journey.screenshot("command-line");
    await journey.keys("\uE00C");
    await journey.gone("[data-testid=command-line-input]");
    expect(await journey.session.execute(shown)).toBe(false);
    await journey.keys(" ");
    await journey.element("[data-testid=which-key]");
    // Which-key alone paints no bar.
    expect(await journey.session.execute(shown)).toBe(false);
    await journey.screenshot("which-key");
  },
  JOURNEY_MS,
);

// spec: UI-1734
test(
  "a small phone without a bottom bar: many cell tabs stay on one row, and the cell fills the rest",
  async () => {
    const cells = Array.from(
      { length: 9 },
      (_, index) => `["./widgets/board", { title: "A long cell title ${index}", instance: "c${index}" }]`,
    );
    const journey = await start("cell-tabs", {
      size: { width: 390, height: 500 },
      home: {
        "alpha/.omfp/init.ts": initFile(`
  ctx.widgets.define("board", "../board.tsx");
  ctx.views.define("board", { title: "Board", layout: ["row", {}, ${cells.join(", ")}] });`),
        "alpha/board.tsx": `export default function Board() { return <p>The board</p>; }`,
      },
    });
    await journey.session.navigate(`${journey.origin}/app/alpha/board?standalone=1`);
    await journey.element("[data-testid=cell-tab]");
    const fits = await journey.until(
      "one row of tabs over a cell reaching the bottom",
      `(() => {
        const tabs = [...document.querySelectorAll('[data-testid=cell-tab]')].map((tab) => tab.getBoundingClientRect());
        const cell = document.querySelector('[role=tabpanel]:not([hidden])').getBoundingClientRect();
        return tabs.length === 9 && tabs.every((tab) => tab.top === tabs[0].top) && cell.top < 100 &&
          cell.bottom === innerHeight && document.documentElement.scrollWidth <= innerWidth;
      })()`,
    );
    expect(fits).toBe(true);
    await journey.screenshot("tabs");
  },
  JOURNEY_MS,
);
