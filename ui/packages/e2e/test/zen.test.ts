/** Zen mode on a phone (UI-1986, UI-2083), by touch on the real stylesheet: what Zen hides must not hide the way out. */
import { afterEach, expect, test } from "bun:test";
import { phone } from "./phone.ts";
import { JOURNEY_MS, start, stopJourneys } from "./support.ts";

afterEach(stopJourneys);
const sheet = "[data-testid=commands-sheet]";
const modeBar = "[data-testid=mode-bar]";
const line = "[data-testid=command-line-input]";

// spec: UI-2083, UI-2084
test(
  "a phone leaves Zen with one tap in the command palette, and commands that ask for more show their line in Zen",
  async () => {
    const j = await start("zen", { folders: ["Maple"] });
    const shown = (css: string) =>
      j.session.execute("return (document.querySelector(arguments[0])?.getClientRects().length ?? 0) > 0;", [css]);
    await j.connected();
    const touch = await phone(j, 390, { mobile: true });
    try {
      await touch.tap("[data-testid=area-action]");
      await touch.tap('[data-command="window.zen"]', "Enter Zen mode");
      await j.element(":root[data-zen=true]");
      await j.gone(sheet);
      expect(await shown(modeBar)).toBe(false);
      await j.screenshot("on");

      // A command that needs an argument opens the `:` line, which takes the focus and so the keyboard.
      await touch.tap("[data-testid=zen-commands]");
      await touch.tap('[data-command="density.set"]');
      await j.element(line);
      expect(await shown(line)).toBe(true);
      expect(await j.session.execute("return document.activeElement?.matches(arguments[0]) ?? false;", [line])).toBe(
        true,
      );
      await j.screenshot("line");
      await touch.tap("[data-testid=command-option]");
      await j.gone(line);
      expect(await shown(modeBar)).toBe(false);

      await touch.tap("[data-testid=zen-commands]");
      await touch.tap('[data-command="window.zen"]', "Exit Zen mode");
      await j.gone(":root[data-zen=true]");
      expect(await shown(modeBar)).toBe(true);
      await j.screenshot("off");
    } finally {
      touch.close();
    }
  },
  JOURNEY_MS,
);
