/** Command palette, real focus, persistent edits and thread drafts across desktop and phone. */
import { afterEach, expect, test } from "bun:test";
import { copyFileSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import type { HarnessCatalog, PaletteList, ThreadSummary } from "@omfp/protocol";
import { installProfiles } from "../../daemon/test/kernel/profiles.ts";
import { Keys } from "../src/webdriver.ts";
import { phone } from "./phone.ts";
import { JOURNEY_MS, start, stopJourneys } from "./support.ts";

afterEach(stopJourneys);
const sheet = "[data-testid=commands-sheet]";
const search = "[data-testid=commands-search]";
const openButton = "[data-testid=palette-open]";
const pinned = '[data-command="quick.review"]';
const swarm = "[data-testid=swarm-dialog]";
const draft = "[data-testid=composer-input]";

// spec: UI-1771, UI-1772, UI-1773, UI-1774, UI-1775, UI-1776, UI-1778, UI-1779, UI-1780, UI-1784, UI-1785, UI-1787, UI-1789
test(
  "a workspace edit reaches a native chat live and on reload, opens swarms without launching, and can be undone by touch",
  async () => {
    const j = await start("palette", {
      folders: ["Maple"],
      model: { native: "Maple" },
      size: { width: 1366, height: 900 },
    });
    const workspaceId = await j.workspaceId("Maple");
    const dir = mkdtempSync(join(j.dir, "palette-profiles-"));
    const fixture = installProfiles(dir, join(j.home, "Maple"));
    fixture.write([fixture.claude, { ...fixture.codex, tools: "omfp" }]);
    copyFileSync(join(dir, "harnesses.json"), join(j.dir, "config", "harnesses.json"));
    const { profiles } = await j.call<HarnessCatalog>("harnesses.list", { workspaceId });
    const profile = profiles.find((p) => p.identity.kind === "claude");
    if (!profile) throw new Error("Missing test harness");
    const first = await j.call<ThreadSummary>("harnesses.create", {
      workspaceId,
      offer: profile.offer,
      access: profile.identity.access,
      prompt: "Compare two trees",
    });
    await j.click(`[data-thread-id="${first.id}"][data-testid=thread-row]`);
    await j.element("[data-testid=message]", "started");
    const access = profile.identity.access === "full" ? "Full YOLO" : "Supervised";
    expect(
      await j.session.execute(
        `
      const el = document.querySelector("[data-testid=header-access]");
      const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      while (walk.nextNode()) {
        const node=walk.currentNode;
        const offset=node.data.indexOf(arguments[0]);
        if (offset<0) continue;
        const range=document.createRange();
        range.setStart(node,offset);
        range.setEnd(node,offset+arguments[0].length);
        const {left,right}=range.getBoundingClientRect();
        for(let p=node.parentElement;p && p!==el.parentElement; p=p.parentElement) {
          const box=p.getBoundingClientRect();
          if (left<box.left-1 || right>box.right+1) return false;
        }
        return true;
      }
      return false;
    `,
        [access],
      ),
    ).toBe(true);
    await j.type(draft, "Keep my unsent note");
    await j.click(openButton);
    await j.element('[data-command="swarm.open"]');
    await j.element('[data-command="thread.access"]');
    await j.screenshot("home");
    const current = await j.call<PaletteList>("palette.list", { workspaceId, query: "swarm" });
    expect(current.actions).toEqual([]);
    expect(current.window?.commands.some((c) => c.id === "swarm.open")).toBe(true);
    await j.call("palette.edit", {
      workspaceId,
      expected: current.revision,
      change: {
        kind: "put",
        action: {
          id: "review",
          title: "Review swarms",
          command: "swarm.open",
          shortcuts: [{ mode: "normal", keys: "Space z s" }],
          pinned: true,
        },
      },
    });
    await j.element(pinned, "Review swarms");
    await j.screenshot("pinned");
    await j.type(search, "full yolo");
    await j.element('[data-command="thread.access"][aria-selected="true"]');
    await j.screenshot("access");
    await j.keys(Keys.escape);
    await j.gone(sheet);
    expect(await j.session.execute("return document.querySelector(arguments[0]).value", [draft])).toBe(
      "Keep my unsent note",
    );
    await j.session.navigate("about:blank");
    await j.session.navigate(`${j.origin}/#thread=${first.id}`);
    await j.connected();
    await j.element(draft);
    // Start in Threads mode. A click from the page body must preserve that mode when the dialog restores focus.
    await j.session.execute("document.activeElement?.blur()");
    await j.click(openButton);
    await j.element(pinned);
    await j.keys(Keys.escape);
    await j.gone(sheet);
    await j.keys(" ");
    const restored = await j.session.executeAsync(`
      const done = arguments[0];
      requestAnimationFrame(() => done(document.activeElement === document.body));
    `);
    expect(restored).toBe(true);
    await j.keys("zs");
    await j.element(swarm);
    await j.screenshot("swarm");
    await j.keys(Keys.escape);
    await j.gone(swarm);
    const touch = await phone(j, 390, { mobile: true });
    try {
      await touch.tap("[data-testid=transcript]", undefined, "swipe");
      await j.element(pinned);
      expect(await j.session.execute("return document.activeElement?.matches('input, textarea')")).toBe(false);
      await touch.tap("[data-testid=sheet-close]");
      await j.gone(sheet);
      await touch.tap("[data-testid=area-action]");
      await j.element(pinned);
      await j.element('[data-group="suggested"] [data-command="thread.access"]', "Full YOLO");
      expect(
        await j.session.execute(`
        const label = document.querySelector('[data-command="thread.access"] .omfp-sheet__label');
        return label.scrollHeight <= label.clientHeight + 1 && label.scrollWidth <= label.clientWidth + 1 &&
          label.getBoundingClientRect().bottom <= document.querySelector(".omfp-palette__list").getBoundingClientRect().bottom;
      `),
      ).toBe(true);
      await j.screenshot("phone");
      await touch.tap(".omfp-palette__foot button", "Customize");
      await j.element(".omfp-palette__action", "Review swarms");
      await j.screenshot("shortcuts");
      await touch.tap(".omfp-palette__settings button", "Undo last change");
      await j.gone(".omfp-palette__action");
      await j.type(".omfp-palette__settings textarea", "Pin recent swarms");
      await touch.tap("[data-testid=palette-destination] button:not([disabled])");
      await touch.tap("[role=option]", "Home · Codex");
      await j.element("[data-testid=palette-destination] .omfp-select__value", "Full YOLO");
      expect(
        await j.session.execute(`
        const panel = document.querySelector(".omfp-palette__settings");
        const value = panel.querySelector(".omfp-select__value");
        const rect = value.getBoundingClientRect();
        return panel.scrollWidth <= panel.clientWidth + 1 &&
          rect.width > 0 && rect.left >= 0 && rect.right <= innerWidth &&
          value.scrollWidth <= value.clientWidth + 1 && value.scrollHeight <= value.clientHeight + 1;
      `),
      ).toBe(true);
      await j.screenshot("request");
      await touch.tap(".omfp-palette__settings button", "Review in chat");
      await j.gone(sheet);
      await j.element("[data-testid=draft-account]", "Home · Codex");
      const prepared = await j.session.execute("return document.querySelector(arguments[0]).value", [draft]);
      expect(prepared).toContain("Pin recent swarms");
      expect(prepared).toContain("palette_edit");
      await j.screenshot("request-draft");
      expect(
        (await j.call<{ threads: readonly ThreadSummary[] }>("threads.list", { workspaceId })).threads,
      ).toHaveLength(1);
      expect((await j.call<PaletteList>("palette.list", { workspaceId })).actions).toEqual([]);
    } finally {
      touch.close();
    }
  },
  JOURNEY_MS,
);

// spec: UI-1786, UI-1788, UI-2195
test(
  "320 CSS px: phone palette fits the filters and stays usable above the keyboard",
  async () => {
    const j = await start("small-palette", { folders: ["Maple"] });
    await j.openThread("Maple", "Find my commands");
    const workspaceId = await j.workspaceId("Maple");
    const { revision } = await j.call<PaletteList>("palette.list", { workspaceId });
    await j.call("palette.edit", {
      workspaceId,
      expected: revision,
      change: {
        kind: "put",
        action: {
          id: "night",
          title: "Night theme",
          command: "window.theme",
          args: ["dark"],
          pinned: true,
          shortcuts: [
            { mode: "normal", keys: "Space Ctrl-Shift-ArrowRight Ctrl-Shift-ArrowRight Ctrl-Shift-ArrowRight" },
          ],
        },
      },
    });
    const touch = await phone(j, 320, { mobile: true });
    try {
      await touch.tap("[data-testid=area-action]");
      await j.element('[data-command="quick.night"]', "Night theme");
      await touch.tap(search);
      // A phone keyboard over the page: the browser reports a shorter visual viewport, the layout viewport stays. The app
      // reads it again after the focus moves (visual-viewport.ts), so the reading itself has to hold.
      const fit = await j.session.executeAsync(
        `
        const [selector, done] = arguments;
        const field = document.querySelector(selector);
        const panel = field.closest("[data-testid=commands-sheet]");
        const height = 320;
        Object.defineProperty(visualViewport, "height", { configurable: true, get: () => height });
        visualViewport.dispatchEvent(new Event("resize"));
        document.fonts.ready.then(() => {
          const tabs = panel.querySelector(".omfp-palette__filters");
          const buttons = Array.from(tabs.querySelectorAll("button"));
          const ctx = document.createElement("canvas").getContext("2d");
          ctx.font = getComputedStyle(field).font;
          const list = panel.querySelector("[role=listbox]");
          const foot = panel.querySelector(".omfp-palette__foot button");
          done({
            search: field.placeholder.length > 0 && ctx.measureText(field.placeholder).width <= field.clientWidth,
            filters: ["All", "Commands", "Threads", "Workspaces", "Views", "Archive"].every(
              label => buttons.some(b => b.textContent.trim() === label)
            ) && tabs.scrollWidth <= tabs.clientWidth + 1 && tabs.scrollHeight <= tabs.clientHeight + 1 &&
              buttons.every(b => b.offsetHeight >= 44 && b.offsetWidth >= 44 && b.scrollWidth <= b.clientWidth + 1),
            results: list.clientHeight >= 44 && list.getBoundingClientRect().top + 44 <= height,
            customize: foot.getBoundingClientRect().bottom <= height
          });
        });
      `,
        [search],
      );
      await j.screenshot("keyboard");
      expect(fit).toEqual({ search: true, filters: true, results: true, customize: true });
      await touch.tap(".omfp-palette__foot button", "Customize");
      await j.element(".omfp-palette__settings");
      const settings = await j.session.execute(`
        const panel = document.querySelector('.omfp-palette__settings');
        const keys = panel.querySelector('.omfp-palette__action kbd');
        return {
          reachable: panel.getBoundingClientRect().bottom <= 320,
          fits: panel.scrollWidth <= panel.clientWidth + 1,
          keys: keys.scrollWidth <= keys.clientWidth + 1
        };
      `);
      await touch.tap(".omfp-palette__top button", "Back to commands");
      await j.element('[data-command="quick.night"]', "Night theme");
      const action = await j.session.execute(`
        const row = document.querySelector('[data-command="quick.night"]');
        const list = row.closest('[role=listbox]');
        const title = row.querySelector('.omfp-sheet__label');
        const keys = row.querySelector('kbd');
        return {
          fits: list.scrollWidth <= list.clientWidth + 1,
          label: title.clientWidth > 0 && title.scrollWidth <= title.clientWidth + 1,
          keys: keys.scrollWidth <= keys.clientWidth + 1
        };
      `);
      expect({ settings, action }).toEqual({
        settings: { reachable: true, fits: true, keys: true },
        action: { fits: true, label: true, keys: true },
      });
    } finally {
      touch.close();
    }
  },
  JOURNEY_MS,
);

// spec: UI-2195
test(
  "searching for a workspace in the command palette jumps to its latest active chat or a new draft when empty",
  async () => {
    const j = await start("palette-workspaces", {
      folders: ["Maple", "Birch", "Okashi"],
      size: { width: 1366, height: 900 },
    });
    const birchId = await j.workspaceId("Birch");
    const olderBirch = await j.openThread("Birch", "Older birch chat");
    const latestBirch = await j.openThread("Birch", "Latest birch chat");
    await j.openThread("Maple", "Current maple chat");
    await j.element("h1", "Current maple chat");

    // Search by workspace name and confirm with Enter -> lands on Birch's latest active chat.
    await j.click(openButton);
    await j.type(search, "Birch");
    await j.element(`[data-workspace="${birchId}"][aria-selected="true"]`, "Workspace · Latest birch chat");
    await j.keys(Keys.enter);
    await j.gone(sheet);
    await j.element("h1", "Latest birch chat");
    expect(latestBirch).not.toBe(olderBirch);

    // Search with the "workspace" keyword for an empty workspace -> opens a new draft in Okashi.
    const okashiId = await j.workspaceId("Okashi");
    await j.click(openButton);
    await j.type(search, "workspace okashi");
    await j.element(`[data-workspace="${okashiId}"][aria-selected="true"]`, "Workspace · New chat");
    await j.keys(Keys.enter);
    await j.gone(sheet);
    await j.element(`[data-testid=draft-thread][data-workspace-id="${okashiId}"][aria-current=true]`);
  },
  JOURNEY_MS,
);
