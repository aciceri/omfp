/** A quiet revision in the real renderer and daemon, reviewed on desktop and a phone. */
import { afterEach, expect, test } from "bun:test";
import type { OverlayInspection } from "@omfp/protocol";
import { Keys } from "../src/webdriver.ts";
import { phone } from "./phone.ts";
import { JOURNEY_MS, start, stopJourneys } from "./support.ts";

afterEach(stopJourneys);

// spec: UI-1790, UI-1791, UI-1792
test(
  "add one panel, inspect its copy and step back on a phone without disturbing a draft",
  async () => {
    const j = await start("overlay", { folders: ["Maple"], size: { width: 1366, height: 900 } });
    const workspaceId = await j.workspaceId("Maple");
    const inspect = () => j.call<OverlayInspection>("overlay.inspect", { workspaceId });
    await j.openThread("Maple", "Review the queue.");
    const draft = "[data-testid=composer-input]";
    await j.type(draft, "Keep my draft");
    await j.command("changes");
    const controls = ".omfp-history button";
    await j.click(controls, "Edit JSON");
    const layer = {
      version: 1,
      panels: [
        {
          id: "jobs",
          title: "Build checks",
          subtitle: "Current run",
          rows: [
            { label: "Mac", value: "3 passed", tone: "good" },
            { label: "Dune", value: "In progress", tone: "warn" },
          ],
        },
      ],
    } as const;
    await j.type(".omfp-history__editor input", "Keep build checks beside chat");
    await j.type(".omfp-history__editor textarea", JSON.stringify(layer));
    await j.click(controls, "Preview");
    await j.element(".omfp-history__diff", "Build checks");
    expect((await inspect()).document.panels).toEqual([]);
    await j.screenshot("preview");
    await j.click(controls, "Apply change");
    await j.element(".omfp-history__list button", "Keep build checks");
    await j.screenshot("history");
    await j.keys(Keys.escape);
    await j.gone(".omfp-history");
    expect((await inspect()).document.panels).toEqual(layer.panels);
    await j.click("[role=tab]", "Build checks");
    await j.element(".omfp-saved-panel", "3 passed");
    await j.screenshot("panel");
    expect(await j.session.execute("return document.querySelector(arguments[0]).value", [draft])).toBe("Keep my draft");
    const touch = await phone(j, 390, { mobile: true });
    try {
      await touch.tap("[data-testid=area-action]");
      await touch.tap(".omfp-palette__foot button", "Customize");
      await touch.tap(".omfp-palette__settings button", "Workspace changes");
      await j.element(".omfp-history__list button", "Keep build checks");
      await j.screenshot("phone");
      await touch.tap(".omfp-history__list button", "Keep build checks");
      await touch.tap(controls, "Step back");
      await j.element(controls, "Apply change");
      expect(
        await j.session.execute(
          "const el=document.querySelector('.omfp-history');return el.scrollWidth<=el.clientWidth+1&&el.getBoundingClientRect().right<=innerWidth+1;",
        ),
      ).toBe(true);
      await j.screenshot("undo");
      await touch.tap(controls, "Apply change");
      await j.element(".omfp-history__list", "Stepped back");
      expect((await inspect()).document.panels).toEqual([]);
    } finally {
      touch.close();
    }
  },
  JOURNEY_MS,
);
