/** Desktop chat menus (UI-2161, UI-2162) in a disposable browser. Capture clipboard and OS browser requests. */
import { afterEach, expect, test } from "bun:test";
import { JOURNEY_MS, start, stopJourneys } from "./support.ts";

afterEach(stopJourneys);

const items = "[data-testid=context-menu-item]";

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
    await j.element(items);
    expect(await j.texts(items)).toEqual(["Copy"]);
    await session.execute("arguments[0].replaceChildren('repainted')", [session.reference(strong)]);
    await j.click(items, "Copy");
    await j.gone(items);
    expect(await session.execute("return document.documentElement.dataset.clip")).toBe("chosen words");
  },
  JOURNEY_MS,
);

// spec: UI-2162
test(
  "a real right click on a Markdown label or a bare URL in code opens the clicked address in the OS browser",
  async () => {
    const j = await start("message-links", { folders: ["atlas"] });
    const docs = "https://example.org/docs?hello=1&lang=en#title";
    const local = "http://localhost:9034/path_(part)?hello=1#docs";
    await j.openThread("atlas", `[**Read more**](${docs}) and \`(${local}).\``);
    const { session } = j;
    await session.execute(`
      window.omfpOwnMenus = true;
      window.omfpOpenExternal = url => { document.documentElement.dataset.opened = url };
    `);
    for (const [selector, url] of [
      ["a strong", docs],
      ["code", local],
    ] as const) {
      const target = await j.element(`[data-role=assistant] ${selector}`);
      await session.rightClick(target);
      await j.element(items);
      expect(await j.texts(items)).toEqual(["Open link in browser", "Copy link"]);
      await j.click(items, "Open link in browser");
      await j.gone(items);
      expect(await session.execute("return document.documentElement.dataset.opened")).toBe(url);
    }
  },
  JOURNEY_MS,
);

// spec: UI-2162, UI-2161
test(
  "plain prompts target the URL under the pointer even when another URL in the same line is selected",
  async () => {
    const j = await start("prompt-links", { folders: ["atlas"] });
    const first = "https://example.org/a";
    const second = "http://[::1]:8080/second?q=a%20b";
    await j.openThread("atlas", `${first} or ${second}.`);
    const { session } = j;
    const prompt = await j.element("[data-role=user] [data-testid=plain-text]");
    const offset = await session.execute(
      `
        window.omfpOwnMenus = true;
        window.omfpOpenExternal = url => { document.documentElement.dataset.opened = url };
        const [el, first, second] = arguments;
        const node = el.firstChild;
        getSelection().setBaseAndExtent(node, 0, node, first.length);
        const range = document.createRange();
        const start = node.data.indexOf(second);
        range.setStart(node, start);
        range.setEnd(node, start + second.length);
        const target = range.getClientRects()[0];
        const box = el.getBoundingClientRect();
        return [Math.round(target.x + target.width/2 - box.x - box.width/2),
                Math.round(target.y + target.height/2 - box.y - box.height/2)];
      `,
      [session.reference(prompt), first, second],
    );
    if (!Array.isArray(offset) || offset.length !== 2 || !offset.every(Number.isInteger)) {
      throw new Error("Expected the second URL to have a measurable position in the prompt");
    }
    await session.rightClick(prompt, offset[0], offset[1]);
    await j.element(items);
    expect(await j.texts(items)).toEqual(["Open link in browser", "Copy link"]);
    await j.click(items, "Open link in browser");
    await j.gone(items);
    expect(await session.execute("return document.documentElement.dataset.opened")).toBe(second);
  },
  JOURNEY_MS,
);
