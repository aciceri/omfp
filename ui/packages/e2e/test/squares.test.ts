/** An agent's work as squares, Show I/O and the Thinking tab (UI-2130..UI-2133) on the real stylesheet. */
import { afterEach, expect, test } from "bun:test";
import { phone } from "./phone.ts";
import { JOURNEY_MS, start, stopJourneys } from "./support.ts";

afterEach(stopJourneys);

const chat = "[data-testid=thread]";
const strip = `${chat} [data-testid=steps] [role=listbox]`;
const marks = `${strip} [role=option]`;
const cards = `${chat} [data-testid=tool-card]`;
const thinking = "[data-testid=thinking-view]";
const [first, second] = [1, 2].map((at) => `${marks}:nth-of-type(${at})`) as [string, string];
const files = { "alpha/notes.md": "# Notes\n\n- water the plants\n" };

// spec: UI-2130, UI-2131, UI-2132, UI-2133
test(
  "work with recorded input and output is squares, each opens, and Show I/O and the Thinking tab show all of it",
  async () => {
    const j = await start("squares", { home: files, size: { width: 1280, height: 800 } });
    await j.openThread("alpha", "work notes.md");
    await j.element("[data-testid=message]", "read ");
    expect(await j.session.execute("return document.querySelector(arguments[0]).ariaLabel;", [strip])).toBe(
      "4 steps, 1 failed",
    );
    expect(await j.texts(marks)).toHaveLength(4);
    expect(await j.texts(cards)).toHaveLength(0);
    expect(await j.texts(`${chat} [data-testid=thinking]`)).toHaveLength(0);
    await j.screenshot("strip");

    await j.click(first);
    await j.element(`${chat} [data-testid=thinking]`, "They should be in one of these files.");
    await j.click(second);
    await j.element(cards, "water the plants");
    await j.screenshot("opened");
    await j.click(second);
    await j.gone(cards);

    await j.command("io on");
    await j.gone(strip);
    await j.element(cards, "missing.md");
    expect(await j.texts(`${chat} [data-testid=thinking]`)).toHaveLength(1);
    await j.screenshot("io");
    await j.command("io");
    await j.gone(cards);

    await j.command("thinking");
    await j.element(`${thinking} [data-testid=thinking]`, "Checking the notes");
    await j.element(`${thinking} [data-testid=tool-card]`, "missing.md");
    await j.screenshot("thinking-tab");
  },
  JOURNEY_MS,
);

// spec: UI-2131, UI-2132
test(
  "on a phone a tap opens a square, and the command palette shows the I/O and hides it",
  async () => {
    const j = await start("squares-phone", { home: files });
    await j.openThread("alpha", "work notes.md");
    await j.element(strip);
    const touch = await phone(j, 390, { mobile: true });
    try {
      await j.element(strip);
      await j.screenshot("strip");
      await touch.tap(`${marks}[data-outcome=failed]`);
      await j.element(cards, "missing.md");
      await j.screenshot("opened");
      await touch.tap("[data-testid=area-action]");
      await touch.tap('[data-command="window.io"]', "Show I/O");
      await j.gone(strip);
      await j.element(cards, "missing.md");
      await touch.tap("[data-testid=area-action]");
      await j.element('[data-command="window.io"]', "Hide I/O");
      await j.screenshot("palette");
      await touch.tap('[data-command="window.io"]', "Hide I/O");
      await j.element(strip);
    } finally {
      touch.close();
    }
  },
  JOURNEY_MS,
);
