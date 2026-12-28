/** A saved model and the plan-based default in a real window (UI-2140, UI-2141, DMN-2098). */
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ThreadList } from "@omfp/protocol";
import { installProfiles } from "../../daemon/test/kernel/profiles.ts";
import { Keys } from "../src/webdriver.ts";
import { phone } from "./phone.ts";
import { JOURNEY_MS, start, stopJourneys } from "./support.ts";

afterEach(stopJourneys);

// spec: UI-2140, UI-2141, DMN-2098, PRT-748
test(
  "pin a model across reloads, then restore the automatic account on a phone",
  async () => {
    const init = `import flavor from "@omfp/flavor";
export default ctx => {
  ctx.plugin(flavor);
  ctx.methods.define("harnesses.allowances", () => ({ version:1, at:Date.now(), models:[
    {profile:"Work",kind:"claude",account:"business",model:"claude-opus-5-6",remaining:25},
    {profile:"Home",kind:"codex",account:"personal",model:"fixture-mini",remaining:80},
  ] }));
};`;
    const j = await start("frontier", { folders: ["alpha"], model: { native: "alpha" }, flavor: { init } });
    const dir = mkdtempSync(join(j.dir, "profiles-"));
    const { claude, codex } = installProfiles(dir, join(j.home, "alpha"));
    writeFileSync(
      join(j.dir, "config", "harnesses.json"),
      JSON.stringify({
        version: 1,
        node: "local",
        profiles: [claude, codex],
        prefer: ["Work", "Home"],
      }),
    );
    const trigger = "[data-testid=model-switcher]";
    const footer = "[data-testid=new-chat-default]";
    const add = "[data-testid=add-thread]";
    await j.click(add);
    await j.element(trigger, "Fixture Mini");
    await j.click(trigger);
    await j.element(footer, "80% left");
    await j.screenshot("automatic");
    await j.click('[data-testid=model-list] [data-key="codex/fixture"]');
    await j.click(`${footer} button:enabled`, "Use for new chats");
    await j.element(footer, "Default for this workspace");
    await j.session.navigate("about:blank");
    await j.session.navigate(j.origin);
    await j.connected();
    await j.click(add);
    await j.element(trigger, "Fixture");
    const small = await phone(j, 320);
    try {
      await small.tap(trigger);
      await j.element(footer, "Default for this workspace");
      await j.element('[data-testid=model-list] [data-key="codex/fixture"][aria-selected=true]');
      await j.screenshot("pinned");
      await small.tap(`${footer} button:enabled`, "Use automatic");
      await j.element('[data-testid=model-list] [data-key="codex/fixture-mini"][aria-selected=true]');
      await j.element(footer, "80% left");
      await j.screenshot("automatic-phone");
      await j.keys(Keys.escape);
      await j.gone("[data-testid=model-switcher-dialog]");
      expect((await j.call<ThreadList>("threads.list", {})).threads).toHaveLength(0);
      await j.type("[data-testid=composer-input]", "Launch the automatic model");
      await small.tap("[data-testid=send]:enabled");
      await j.element("[data-testid=message]", "Launch the automatic model");
      const { threads } = await j.call<ThreadList>("threads.list", {});
      expect(threads.map((t) => t.harness?.id)).toEqual(["Home"]);
      expect(await j.call("thread.state", { threadId: threads[0]?.id })).toMatchObject({
        model: { id: "fixture-mini" },
      });
    } finally {
      small.close();
    }
  },
  JOURNEY_MS,
);
