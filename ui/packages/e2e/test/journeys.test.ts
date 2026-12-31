// The end-to-end journeys (06-testing.md): the web bundle served by an in-process daemon with the real hosts and a
// scripted model, driven in headless Chromium through chromedriver. Includes live view changes (UI-431, UI-1110, UI-1977).
// Not part of `test:plain`: run them with `bun test packages/e2e` inside `nix develop` (chromedriver, Chromium).

import { afterEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { WorkspaceList } from "@omfp/protocol";
import { enroll, permitWorker } from "../../daemon/test/kernel/enrolled.ts";
import { configured } from "../../daemon/test/kernel/profiles.ts";
import { client, removeDir } from "../../daemon/test/kernel/support.ts";
import { Keys } from "../src/webdriver.ts";
import { initFile, JOURNEY_MS, start, stopJourneys } from "./support.ts";

afterEach(stopJourneys);

test(
  "the app opens with the token and lists the workspaces of the root",
  async () => {
    const journey = await start("first-run", { folders: ["alpha", "beta"] });
    await journey.element("[data-testid=workspace-section]", "alpha");
    await journey.element("[data-testid=workspace-section]", "beta");
    const names = await journey.texts("[data-testid=workspace-section-name]");
    expect(names).toEqual(["alpha", "beta"]);
    await journey.screenshot("listed");
  },
  JOURNEY_MS,
);

// spec: UI-1731, UI-1737, UI-1739, UI-1978
test(
  "without Pi, start with a work account and hand the chat to a new personal thread",
  async () => {
    const j = await start("native", { folders: ["alpha"], model: { native: "alpha" } });
    await j.click("[data-testid=add-thread]");
    await j.click("[data-testid=model-switcher]:enabled");
    await j.element("[role=option]", "Work · Claude Code");
    expect(await j.texts("[data-testid=model-accounts] [role=option]")).toHaveLength(2);
    await j.screenshot("accounts");
    await j.click("[role=option]", "Work · Claude Code");
    await j.keys(Keys.escape);
    await j.gone("[data-testid=model-switcher-dialog]");
    await j.type("[data-testid=composer-input]", "Original request", { enter: true });
    await j.element("[data-testid=message]", "started");
    await j.element("[data-testid=harness-account]", "business");
    await j.click("[data-testid=header-more]");
    await j.click("[data-testid=handoff-open]");
    const option = "[data-testid=handoff-target] button:not([disabled])";
    await j.click(option);
    await j.click("[role=option]", "Home · Codex");
    await j.type(".omfp-handoff textarea", "Check the count");
    await j.screenshot("handoff");
    await j.click("[data-testid=handoff-send]");
    await j.element("[data-testid=message]", "reply Continue from this user-selected handoff.");
    await j.element("[data-testid=harness-account]", "personal");
    const messages = await j.texts("[data-testid=message]");
    expect(messages.find((message) => message.includes("reply "))).toContain("Check the count");
    expect(messages.join(" ")).toContain("Original request");
    await j.screenshot("account");
    await j.click("[data-testid=header-more]");
    await j.click("[data-testid=fork-lineage]", "Handed off from");
    await j.element("[data-testid=message]", "Original request");
    await j.element("[data-testid=harness-account]", "business");
  },
  JOURNEY_MS,
);

// spec: UI-1732, UI-1733, UI-1735, UI-1737, UI-1740, UI-1751
test(
  "the pool keeps the remote Claude account visible while a pinned child waits for Work",
  async () => {
    const j = await start("pool", { folders: ["alpha"], model: { native: "alpha" } });
    const f = configured();
    // The local Codex profile is also called Home. The two profiles must remain distinguishable.
    f.write(
      [{ ...f.claude, id: "Home", account: "personal", model: "personal", login: "personal@example.invalid" }],
      "laptop",
    );
    const home = await f.launch();
    const c = client(j.daemon);
    try {
      const account = permitWorker(home, "local", "laptop", "Home", "personal");
      enroll({ dir: join(j.dir, "config") }, [account.outgoing(home, join(j.home, "alpha"))], []);
      const workspaceId = await j.workspaceId("alpha");
      const work = (await c.call("harnesses.list", { workspaceId })).profiles.find((p) => p.identity.id === "Work");
      if (!work) throw new Error("The test needs a local Work account.");
      const { id: threadId } = await c.call("harnesses.create", {
        workspaceId,
        offer: work.offer,
        access: "full",
        prompt: "wait",
      });
      const panel = ".omfp-swarm";
      await j.click("[data-testid=add-thread]");
      await j.type("[data-testid=composer-input]", "Compare both implementations");
      await j.click("[data-testid=palette-open]");
      await j.click("[data-testid=commands-row][data-command='swarm.open']");
      await j.click(".omfp-swarm label", "Full YOLO");
      await j.click(".omfp-swarm label", "Work · Claude Code");
      await j.click(".omfp-swarm label", "Home · Claude Code");
      await j.element(panel, "Sign-ins stay on their own machines.");
      await j.click(".omfp-swarm .omfp-select button", "Work · Claude Code");
      await j.click("[role=option]", "Balance across the pool");
      await j.screenshot("choices");
      await j.click(".omfp-swarm button", "Add task");
      await j.type(".omfp-swarm__task textarea", "Check the local change");
      await j.click(".omfp-swarm__task .omfp-select button", "Balance across the pool");
      await j.click("[role=option]", "Work · Claude Code");
      await j.click(".omfp-swarm button", "Start swarm");
      await j.element(panel, "Waiting for children");
      await j.element(panel, "task-1 · Queued");
      await j.element(".omfp-swarm__task", "Home · Claude Code · personal · laptop");
      await j.screenshot("waiting");
      const readReport = async () => {
        await j.click(".omfp-swarm button", "Show report");
        await j.element(panel, "Copy report");
        return j.session.execute("return document.querySelector('.omfp-swarm__report textarea').value", []);
      };
      expect(await readReport()).toContain("Run on · Work · Claude Code · business · local");
      await j.click(".omfp-swarm button", "Hide report");
      await c.call("thread.abort", { threadId });
      await j.element(panel, "2 of 2 tasks complete");
      await j.element(".omfp-swarm__result", "resumed");
      await j.screenshot("done");
      const tasks = await j.texts(".omfp-swarm__recent button");
      expect(tasks[0]).toContain("personal · laptop");
      expect(tasks[1]).toContain("business · local");
      const report = await readReport();
      expect(report).not.toContain("Run on ·");
      expect(report).toContain("Home · Claude Code · personal · laptop");
      expect(report).toContain("Work · Claude Code · business · local");
      expect(report).not.toContain("Codex");
    } finally {
      c.close();
      await home.stop();
      removeDir(home);
    }
  },
  JOURNEY_MS,
);

// spec: UI-020, UI-023, UI-765, UI-2131
test(
  "+ workspace opens a draft; its first prompt creates a thread, and a read's square opens its tool card",
  async () => {
    const journey = await start("messages", { home: { "alpha/README.md": "# hello from alpha\n" } });
    await journey.click("[data-testid=add-workspace]");
    await journey.type("[data-testid=new-workspace-input]", "garden", { enter: true });
    await journey.element("[data-testid=workspace-section-name]", "garden");
    const { workspaces } = await journey.call<WorkspaceList>("workspaces.list", {});
    const garden = workspaces.find(({ name }) => name === "garden");
    if (garden === undefined) throw new Error("garden is missing from workspaces.list");
    const scope = `[data-workspace-id="${garden.id}"]`;
    await journey.element(`[data-testid=draft-thread]${scope}`);
    expect(garden.threadIds).toEqual([]);
    await journey.type("[data-testid=composer-input]", "hello there", { enter: true });
    await journey.element(`${scope} [data-testid=thread-row]`);
    await journey.element("[data-testid=message]", "you said hello there");
    await journey.screenshot("answered");

    // A tool call shows as a square, which opens its card; the thread of a workspace with a file reads it.
    const thread = await journey.call<{ id: string }>("threads.create", {
      workspace: { id: await journey.workspaceId("alpha") },
      prompt: "read README.md",
    });
    await journey.click(`[data-testid=thread-row][data-thread-id="${thread.id}"]`);
    await journey.element("[data-testid=message]", "read done: # hello from alpha");
    await journey.openCall();
    await journey.element("[data-testid=tool-card][data-tool=read]", "README.md");
    await journey.screenshot("tool-card");
  },
  JOURNEY_MS,
);

test(
  "a file opens in the main tabs",
  async () => {
    const journey = await start("files", { home: { "alpha/notes/todo.md": "- water the plants\n" } });
    const thread = await journey.call<{ id: string }>("threads.create", {
      workspace: { id: await journey.workspaceId("alpha") },
      prompt: "read notes/todo.md",
    });
    await journey.click(`[data-testid=thread-row][data-thread-id="${thread.id}"]`);
    await journey.openCall();
    await journey.click("[data-testid=tool-path-open]");
    // The file opens as a tab of the main tabs, behind the chat until picked.
    await journey.click("[data-testid=file-tab]", "todo.md");
    await journey.element("[data-testid=file]", "water the plants");
    await journey.screenshot("file-tab");
  },
  JOURNEY_MS,
);

/** A workspace's init file declaring a view with a widget. */
const INIT = (view: string) =>
  initFile(`  ctx.widgets.define("hello", "./hello.tsx");
  ctx.views.define("${view}", { title: "${view}", layout: ["row", {}, "omfp:chat", "hello"] });`);

const WIDGET = `export default function Hello() {
  return <p data-testid="hello-widget">hello from the widget</p>;
}
`;

// spec: UI-105, UI-302, UI-431, UI-1110, UI-1977
test(
  "a workspace's init.ts adds a view with a widget; after an edit and a reload, the new view appears",
  async () => {
    const journey = await start("init", {
      home: { "alpha/.omfp/init.ts": INIT("garden"), "alpha/.omfp/hello.tsx": WIDGET, "alpha/README.md": "x\n" },
    });
    const id = await journey.workspaceId("alpha");
    const thread = await journey.call<{ id: string }>("threads.create", { workspace: { id }, prompt: "hi" });
    await journey.click(`[data-testid=thread-row][data-thread-id="${thread.id}"]`);
    await journey.element("[data-testid=mode-view][data-view=garden]");
    await journey.command("view garden");
    await journey.element("[data-testid=view][data-view=garden]");
    await journey.element("[data-testid=hello-widget]", "hello from the widget");
    await journey.screenshot("view");

    // The reload and the window use separate connections. Keep the line open
    // through the change and wait for what this window can actually select.
    await journey.session.execute("document.activeElement?.blur();");
    await journey.keys(":");
    await journey.element("[data-testid=command-line-input]");
    await journey.keys("view ");
    const option = (name: string) => `[data-testid=command-option][data-value="view ${name}"]`;
    await journey.element(option("garden"));
    await journey.keys(Keys.arrowUp);
    await journey.element(`${option("garden")}[aria-selected=true]`);
    const init = join(journey.home, "alpha", ".omfp", "init.ts");
    mkdirSync(join(init, ".."), { recursive: true });
    writeFileSync(init, INIT("orchard"));
    await journey.call("workspaces.reload_init", { workspaceId: id });
    await journey.element(option("orchard"));
    await journey.gone(option("garden"));
    await journey.keys(Keys.enter);
    expect(await journey.session.execute("return document.activeElement?.value")).toBe("view ");
    await journey.element("[data-testid=command-line-error]", "Choose again");
    await journey.screenshot("choice-removed");
    await journey.keys(`orchard${Keys.enter}`);
    await journey.gone("[data-testid=command-line]");
    await journey.element("[data-testid=view][data-view=orchard]");
    await journey.element("[data-testid=hello-widget]", "hello from the widget");
    await journey.screenshot("reloaded");
  },
  JOURNEY_MS,
);
