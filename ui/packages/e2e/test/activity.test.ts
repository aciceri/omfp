/** Native receipt strips in the built client on desktop and a touch phone (UI-1989..UI-1991). */
import { afterEach, expect, test } from "bun:test";
import { copyFileSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import type { HarnessCatalog, ThreadSummary } from "@omfp/protocol";
import { installProfiles } from "../../daemon/test/kernel/profiles.ts";
import { Keys } from "../src/webdriver.ts";
import { phone } from "./phone.ts";
import { JOURNEY_MS, start, stopJourneys } from "./support.ts";

afterEach(stopJourneys);

// spec: UI-1989, UI-1990, UI-1991, UI-052, UI-205
test(
  "a run of native status marks including a bare failure cross survives reload and touch inspection",
  async () => {
    const j = await start("activity", {
      folders: ["Maple"],
      model: { native: "Maple" },
      size: { width: 1280, height: 800 },
    });
    const workspaceId = await j.workspaceId("Maple");
    const dir = mkdtempSync(join(j.dir, "profiles-"));
    const profiles = installProfiles(dir, join(j.home, "Maple"));
    profiles.write([{ ...profiles.antigravity, id: "Antigravity", account: "Test" }], "Mac");
    copyFileSync(join(dir, "harnesses.json"), join(j.dir, "config", "harnesses.json"));
    const {
      profiles: [profile],
    } = await j.call<HarnessCatalog>("harnesses.list", { workspaceId });
    if (!profile) throw new Error("Missing isolated Antigravity profile");
    const thread = await j.call<ThreadSummary>("harnesses.create", {
      workspaceId,
      offer: profile.offer,
      access: "full",
      prompt: "Run the project checks and report any failures.",
    });
    await j.click(`[data-thread-id="${thread.id}"][data-testid=thread-row]`);
    const strip = ".omfp-tool-strip";
    const marks = `${strip} [role=option]`;
    const tip = ".omfp-tool-strip__tip";
    const finished = "One check failed.";
    const inspect = async () => {
      await j.element("[data-testid=message]", finished);
      expect(await j.texts("[data-testid=tool-card]")).toHaveLength(0);
      expect(await j.texts(strip)).toHaveLength(1);
      expect(await j.texts(marks)).toHaveLength(25);
      expect(
        await j.session.execute(
          `
        const strip = document.querySelector(arguments[0]);
        const children = Array.from(strip.children);
        const boxes = children.map(el => el.getBoundingClientRect());
        const styles = children.map(el => getComputedStyle(el));
        const mid = (b) => (b.top + b.bottom) / 2;
        const last = children.at(-1);
        const cross = last.querySelector("svg.omfp-tool-strip__cross");
        return {
          horizontal: boxes.every((box, i) => Math.abs(mid(box) - mid(boxes[0])) < 1 && (i === 0 || Math.abs(box.left - boxes[i-1].right) < 0.5)),
          target: strip.clientHeight >= 24 && strip.clientHeight <= 32,
          overflow: strip.scrollWidth - strip.clientWidth,
          okHeight: styles.slice(0, -1).every(style => style.height === '4px'),
          failedCross: last.dataset.outcome === 'failed' && Boolean(cross) && cross.getBoundingClientRect().width === 8,
          sameToolColor: styles.at(-1).color === styles[0].color,
          colors: new Set(styles.map(style => style.color)).size
        };
      `,
          [strip],
        ),
      ).toEqual({
        horizontal: true,
        target: true,
        overflow: 0,
        okHeight: true,
        failedCross: true,
        sameToolColor: true,
        colors: 4,
      });
      return j.session.execute(
        `return Array.from(document.querySelector(arguments[0]).children, el => [el.dataset.outcome, getComputedStyle(el).color]);`,
        [strip],
      );
    };
    const initial = await inspect();
    expect(initial).toHaveLength(25);
    await j.screenshot("overview");
    await j.click(`${marks}:first-child`);
    await j.element(tip, "antigravity.read");
    await j.keys("\uE014");
    await j.element(tip, "antigravity.execute");
    await j.keys("\uE010");
    await j.element(tip, "antigravity.read · failed");
    await j.screenshot("detail");
    await j.keys(Keys.escape);
    await j.gone(tip);
    await j.session.navigate("about:blank");
    await j.session.navigate(`${j.origin}/#thread=${thread.id}`);
    expect(await inspect()).toEqual(initial);
    const touch = await phone(j, 320, { mobile: true });
    try {
      await j.element(strip);
      expect(
        await j.session.execute(
          `
     const strip=document.querySelector(arguments[0]);
     const first=strip.firstElementChild.getBoundingClientRect();
     const last=strip.lastElementChild.getBoundingClientRect();
     const mid=(b)=>(b.top+b.bottom)/2;
     return strip.offsetHeight>=24 && strip.offsetHeight<=32 && Math.abs(mid(first)-mid(last))<1 && strip.getBoundingClientRect().right<=innerWidth &&
       document.documentElement.scrollWidth<=innerWidth;`,
          [strip],
        ),
      ).toBe(true);
      await touch.tap(`${marks}:nth-child(3)`);
      await j.element(tip, "antigravity.edit");
      await j.screenshot("phone");
      // Exercise a three-hour call on the same narrow viewport without waiting three hours.
      expect(
        await j.session.execute(
          `
        const strip = document.querySelector(arguments[0]);
        const mark = strip.firstElementChild;
        mark.style.setProperty("--omfp-activity-seconds", "10800");
        return {
          length: Math.round(100 * mark.getBoundingClientRect().width / strip.getBoundingClientRect().width) / 100,
          wrapped: strip.children[1].getBoundingClientRect().top > mark.getBoundingClientRect().top,
          contained: strip.getBoundingClientRect().right <= innerWidth && document.documentElement.scrollWidth <= innerWidth
        };`,
          [strip],
        ),
      ).toEqual({ length: 1, wrapped: true, contained: true });
      await j.keys("\uE010");
      await j.element(tip, "antigravity.read · failed");
      expect(
        await j.session.execute(
          `
        const strip = document.querySelector(arguments[0]);
        return strip.getAttribute('aria-activedescendant') === strip.lastElementChild.id &&
          strip.lastElementChild.getBoundingClientRect().right <= innerWidth;`,
          [strip],
        ),
      ).toBe(true);
    } finally {
      touch.close();
    }
  },
  JOURNEY_MS,
);
