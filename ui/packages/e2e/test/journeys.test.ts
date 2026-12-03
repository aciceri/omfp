// The end-to-end journeys (06-testing.md): the web bundle served by an in-process daemon with the real hosts and a
// scripted model, driven in headless Chromium through chromedriver. Each journey starts its own daemon and browser.
// Not part of `test:plain`: run them with `bun test packages/e2e` inside `nix develop` (chromedriver, Chromium).

import { afterEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { WorkspaceList } from "@omfp/protocol";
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

test(
  "+ workspace creates a workspace and opens a draft thread in it",
  async () => {
    const journey = await start("new-workspace");
    await journey.click("[data-testid=add-workspace]");
    await journey.type("[data-testid=new-workspace-input]", "garden", { enter: true });
    await journey.element("[data-testid=workspace-section-name]", "garden");
    await journey.element("[data-testid=draft-thread]");
    const { workspaces } = await journey.call<WorkspaceList>("workspaces.list", {});
    expect(workspaces.map(({ name }) => name)).toContain("garden");
  },
  JOURNEY_MS,
);

test(
  "a first message creates a thread whose answer streams in, with a tool card",
  async () => {
    const journey = await start("messages", { home: { "alpha/README.md": "# hello from alpha\n" } });
    await journey.click("[data-testid=add-workspace]");
    await journey.type("[data-testid=new-workspace-input]", "chat", { enter: true });
    await journey.element("[data-testid=draft-thread]");
    await journey.type("[data-testid=composer-input]", "hello there", { enter: true });
    await journey.element("[data-testid=thread-row]");
    await journey.element("[data-testid=message]", "you said hello there");
    await journey.screenshot("answered");

    // A tool call shows as a card; the thread of a workspace with a file reads it.
    await journey.call("threads.create", {
      workspace: { id: await journey.workspaceId("alpha") },
      prompt: "read README.md",
    });
    await journey.click("[data-testid=thread-row]", "read README.md");
    await journey.element("[data-testid=tool-card]");
    await journey.element("[data-testid=message]", "read done");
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
    await journey.element("[data-testid=tool-card]");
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

test(
  "a workspace's init.ts adds a view with a widget; after an edit and a reload, the new view appears",
  async () => {
    const journey = await start("init", {
      home: { "alpha/.omfp/init.ts": INIT("garden"), "alpha/.omfp/hello.tsx": WIDGET, "alpha/README.md": "x\n" },
    });
    const id = await journey.workspaceId("alpha");
    const thread = await journey.call<{ id: string }>("threads.create", { workspace: { id }, prompt: "hi" });
    await journey.click(`[data-testid=thread-row][data-thread-id="${thread.id}"]`);
    await journey.element("[data-testid=view]");
    await journey.command("view garden");
    await journey.element("[data-testid=view][data-view=garden]");
    await journey.element("[data-testid=hello-widget]", "hello from the widget");
    await journey.screenshot("view");

    const init = join(journey.home, "alpha", ".omfp", "init.ts");
    mkdirSync(join(init, ".."), { recursive: true });
    writeFileSync(init, INIT("orchard"));
    await journey.call("workspaces.reload_init", { workspaceId: id });
    await journey.command("view orchard");
    await journey.element("[data-testid=view][data-view=orchard]");
    await journey.element("[data-testid=hello-widget]", "hello from the widget");
    await journey.screenshot("reloaded");
  },
  JOURNEY_MS,
);
