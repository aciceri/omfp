/** UI-1754, UI-1755, UI-1756, UI-1760. A phone is a window on a machine. Changing machines deliberately creates a reviewable draft. */
import { afterEach, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { HarnessCatalog, ThreadList, ThreadSummary } from "@omfp/protocol";
import { startDaemon } from "../../daemon/src/index.ts";
import { installProfiles } from "../../daemon/test/kernel/profiles.ts";
import { webBundle } from "../src/journey.ts";
import { phone } from "./phone.ts";
import { JOURNEY_MS, start, stopJourneys } from "./support.ts";

afterEach(stopJourneys);
const message = "[data-testid=message]",
  menu = "[data-testid=header-more]",
  handoffOpen = "[data-testid=handoff-open]",
  choices = "[data-testid=handoff-target] button:not([disabled])",
  link = "[data-testid=handoff-link]";
const threads = "[data-testid=area-button][data-area=threads]";
const input = ".omfp-handoff textarea";
const send = "[data-testid=handoff-send]:not([disabled])";

// spec: UI-1754, UI-1755, UI-1756, UI-1759, UI-1760, UI-1761, UI-1762, DMN-1801
test(
  "continue on a phone, change computers and harness, then reopen the original chat",
  async () => {
    const j = await start("phone-transfer", { folders: ["atlas"], model: { native: "atlas" } });
    const config = join(j.dir, "other-config");
    const home = join(j.dir, "other-home");
    const workspace = join(home, "atlas");
    mkdirSync(config);
    mkdirSync(workspace, { recursive: true });
    const userInit = join(config, "init.ts");
    copyFileSync(join(j.dir, "config", "init.ts"), userInit);
    const profiles = installProfiles(config, workspace);
    profiles.write([{ ...profiles.codex, id: "Studio", access: "supervised" }], "Home");
    const other = await startDaemon({
      configDir: config,
      dataDir: join(j.dir, "other-data"),
      userInit,
      home,
      webDir: await webBundle(),
      pi: false,
    });
    const homeOrigin = `http://127.0.0.1:${other.port}`;
    const token = randomBytes(32).toString("hex");
    const pair = (dir: string, name: string, node: string, origin: string, path: string) =>
      writeFileSync(
        join(dir, "handoffs.json"),
        JSON.stringify({ version: 1, node: name, links: [{ project: "atlas", node, origin, workspace: path, token }] }),
        { mode: 0o600 },
      );
    const { session } = j;
    async function capture(label: string) {
      // Wait for the entering dialog and the web font before checking what fits on the phone.
      const overflow = await session.executeAsync(`
      const done=arguments[arguments.length-1];
      document.fonts.ready.then(()=>requestAnimationFrame(()=>{
       const opening=[...document.querySelectorAll(".omfp-modal-overlay,.omfp-modal")].flatMap(el=>el.getAnimations()).filter(a=>a.playState==="running");
       Promise.allSettled(opening.map(a=>a.finished)).then(()=>done([...document.querySelectorAll(".omfp-handoff :is(button,a,textarea,p)")].filter(e=>{
         const r=e.getBoundingClientRect();
         return r.width&&(r.left<0||r.right>innerWidth||e.scrollWidth>e.clientWidth+1);
       }).map(e=>e.className)));
      }));
     `);
      await j.screenshot(label);
      expect(overflow).toEqual([]);
    }
    let screen: Awaited<ReturnType<typeof phone>> | undefined;
    try {
      pair(join(j.dir, "config"), "Work", "Home", homeOrigin, join(j.home, "atlas"));
      pair(config, "Home", "Work", j.origin, workspace);
      const workspaceId = await j.workspaceId("atlas");
      const { profiles: available } = await j.call<HarnessCatalog>("harnesses.list", { workspaceId });
      const account = available.find((p) => p.identity.kind === "claude");
      if (!account) throw new Error("Missing first account");
      const first = await j.call<ThreadSummary>("harnesses.create", {
        workspaceId,
        offer: account.offer,
        access: account.identity.access,
        prompt: "Keep this first note here.",
      });
      await j.click(`[data-thread-id="${first.id}"][data-testid=thread-row]`);
      await j.element(message, "started");
      // Releasing an idle host must preserve the native conversation when the phone takes over.
      const native = async () =>
        (await j.call<{ session?: { session_id: string } }>("thread.state", { threadId: first.id })).session
          ?.session_id;
      const before = await native();
      expect(!!before).toBe(true);
      await j.call("thread.stop", { threadId: first.id });
      await session.navigate("about:blank");
      await session.navigate(`${j.origin}/#thread=${first.id}`);
      await j.connected();
      screen = await phone(j, 320, { mobile: true });
      await j.element(message, "Keep this first note here.");
      await j.type("[data-testid=composer-input]", "Check that our offline draft survives a restart.");
      await screen.tap("[data-testid=send]:not([disabled])");
      await j.element(message, "resumed");
      expect(await native()).toBe(before);
      await capture("resume");
      await screen.tap(menu);
      await screen.tap(handoffOpen);
      await screen.tap("[data-testid=handoff-last]");
      await j.until(
        "the selected exchange in the editable handoff",
        "document.querySelector('.omfp-handoff textarea')?.value.includes('resumed')",
      );
      await screen.tap(choices);
      await screen.tap("[role=option]", "Home · atlas");
      await j.element(".omfp-handoff", homeOrigin);
      await capture("source");
      const excerpt = await session.execute("return document.querySelector(arguments[0]).value", [input]);
      expect(excerpt).toBe("You\nCheck that our offline draft survives a restart.\n\nAssistant\nresumed");
      await screen.tap(send);
      await j.element(link, "Open Home");
      const address = await session.execute("return document.querySelector(arguments[0]).href", [link]);
      expect(
        typeof address === "string" &&
          address.startsWith(`${homeOrigin}/#handoff=`) &&
          /^\w{8}-[0-9a-f-]{27}$/.test(address.slice(homeOrigin.length + 10)),
      ).toBe(true);
      await capture("sent");
      const original = screen;
      await session.followNewTab(() => original.tap(link));
      original.close();
      screen = undefined;
      await j.element("[data-testid=token-screen]");
      expect(
        await session.execute(
          "return document.querySelector('[data-testid=handoff-dialog]')===null && !document.body.innerText.includes('offline draft')",
        ),
      ).toBe(true);
      const second = await phone(j, 390, { mobile: true });
      screen = second;
      await j.type("[data-testid=token-input]", other.token);
      await second.tap("[data-testid=token-submit]");
      await j.element(input);
      expect(await session.execute("return document.querySelector(arguments[0]).value", [input])).toBe(excerpt);
      expect(await session.execute("return document.querySelector('[data-testid=handoff-send]').disabled")).toBe(true);
      await capture("review");
      // The same pending item is reachable without a deep link from the installed app on the second machine.
      await second.tap(".omfp-handoff button", "Close");
      await j.gone(".omfp-handoff");
      await second.tap(threads);
      await second.tap("[data-testid=handoff-inbox-open]");
      await j.element("[data-testid=handoff-pending]", "Work · atlas");
      await capture("inbox");
      await second.tap("[data-testid=handoff-pending]");
      await j.element(input);
      await second.tap(choices);
      await second.tap("[role=option]", "Studio · Codex");
      await j.element("[data-testid=handoff-choice]", "Native tools only");
      await capture("selected");
      await second.tap(send);
      await j.gone(".omfp-handoff");
      await j.element(message, "reply");
      expect((await j.texts(message)).join(" ")).not.toContain("Keep this first note here.");
      expect(await j.texts("[data-testid=composer-account]")).toEqual(["Studio · Codex personal on Home Supervised"]);
      await capture("continued");
      await second.tap(menu);
      await second.tap(handoffOpen);
      await j.element(link, "Return to Work");
      await capture("return");
      const originalLink = await session.execute("return document.querySelector(arguments[0]).href", [link]);
      if (typeof originalLink !== "string" || !originalLink.startsWith(`${j.origin}/#handoff=`))
        throw new Error("Missing return link for Work");
      await second.tap("[data-testid=handoff-reply]");
      const reply = await session.execute("return document.querySelector(arguments[0]).value", [input]);
      if (typeof reply !== "string" || !reply.startsWith("Assistant\nreply"))
        throw new Error("Expected just the last finished answer");
      await second.tap(choices);
      await second.tap("[role=option]", "Work · atlas");
      await j.element(".omfp-handoff", j.origin);
      await second.tap(send);
      await j.element(link, "Open Work");
      await session.followNewTab(() => second.tap(link));
      second.close();
      screen = undefined;
      await j.connected();
      await j.element(input);
      screen = await phone(j, 320, { mobile: true });
      await screen.tap("[data-testid=handoff-existing]");
      await screen.tap(choices);
      await j.element("[role=option]", "Keep this first note");
      await capture("return-choice");
      await screen.tap("[role=option]", "Keep this first note");
      await j.element(".omfp-handoff", "Claude");
      // Cut the test harness's echoed context from the note. The composer must receive just this edit.
      expect(await session.execute("return document.querySelector(arguments[0]).value", [input])).toBe(reply);
      await screen.tap(input);
      await session.execute("document.querySelector(arguments[0]).select()", [input]);
      const reviewed = "Please test a second disconnect too.";
      await j.type(input, reviewed);
      await capture("existing");
      await screen.tap(send);
      await j.gone(".omfp-handoff");
      await j.element(message, "Keep this first note here.");
      const box = "[data-testid=composer-input]";
      await j.element(box);
      expect(await session.execute("return document.querySelector(arguments[0]).value", [box])).toBe(
        `From another chat\n\n${reviewed}`,
      );
      expect((await j.texts(message)).join(" ")).not.toContain("From another chat");
      expect(await native()).toBe(before);
      expect(await j.texts("[data-testid=composer-account]")).toEqual([
        "Work · Claude Code business on local Full YOLO",
      ]);
      await capture("composer");
      await screen.tap("[data-testid=send]:not([disabled])");
      await j.element(message, "From another chat");
      await j.until(
        "Claude answered again in the original conversation",
        "document.querySelectorAll(args[0]).length>=6 && [...document.querySelectorAll(args[0])].at(-1).innerText.includes('resumed')",
        [message],
      );
      expect(await native()).toBe(before);
      await capture("roundtrip");
      screen.close();
      screen = undefined;
      // Open the initial return link independently. It must still resolve to the original thread.
      await session.navigate("about:blank");
      await session.navigate(originalLink);
      await j.connected();
      await j.element(message, "Keep this first note here.");
      await j.element(message, "resumed");
      expect((await j.call<ThreadList>("threads.list", {})).threads.map((t) => t.id)).toEqual([first.id]);
      await j.element(message, reviewed);
      expect((await j.texts(message)).join(" ")).not.toContain("Continue from this user-selected handoff.");
      expect(await native()).toBe(before);
    } finally {
      screen?.close();
      await other.stop();
      // Keep the three browser tabs and both daemon drains inside the journey budget.
      // afterEach still covers setup failure or a timeout before this point.
      await stopJourneys();
    }
  },
  JOURNEY_MS,
);
