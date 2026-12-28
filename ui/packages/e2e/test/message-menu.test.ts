/** Desktop chat menus (UI-2161) in a disposable browser. Capture writes without touching the system clipboard. */
import { afterEach, expect, test } from "bun:test";
import { JOURNEY_MS, start, stopJourneys } from "./support.ts";

afterEach(stopJourneys);

// spec: UI-2161
test(
  "Copy keeps just the selected words of a reply while the menu has focus",
  async () => {
    const j = await start("message-menu", { folders: ["atlas"] });
    await j.openThread("atlas", "Before **first chosen words last** after.");
    const { session } = j;
    const strong = await j.element("[data-role=assistant] strong", "first chosen words last");
    await session.execute(
      `
        window.omfpOwnMenus = true;
        const record = value => { document.documentElement.dataset.clip = value };
        Object.defineProperty(navigator, "clipboard", { value: { writeText: async value => record(value) } });
        window.omfpEdit = action => {
          if (action !== "copy") return false;
          record(String(getSelection()));
          return true;
        };
        const node = arguments[0].firstChild;
        getSelection().setBaseAndExtent(node, 6, node, 18);
      `,
      [session.reference(strong)],
    );
    await session.rightClick(strong);
    const items = "[data-testid=context-menu-item]";
    await j.element(items);
    expect(await j.texts(items)).toEqual(["Copy"]);
    await session.execute("arguments[0].replaceChildren('repainted')", [session.reference(strong)]);
    await j.click(items, "Copy");
    await j.gone(items);
    expect(await session.execute("return document.documentElement.dataset.clip")).toBe("chosen words");
  },
  JOURNEY_MS,
);
