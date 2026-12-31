/** L4: `window.io` (UI-2132) and `view.thinking` (UI-2133) in the real frame, over a fake client. */

import { afterEach, beforeEach, expect, test } from "bun:test";
import type { ThreadEvent } from "@omfp/core";
import { act, cleanup, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Frame } from "../../src/frame/frame.tsx";
import { SELECTED_THREAD, SHOW_IO } from "../../src/sdk/index.ts";
import { BUILTIN_WIDGETS } from "../../src/view/registry.ts";
import { thread, workspace } from "../support/fixtures.ts";
import { ManualTimers, renderWithHost, testHost } from "../support/host.tsx";
import { MemoryStorage } from "../support/storage.ts";
import { fakeLayout } from "../widgets/chat/layout.ts";

let restoreLayout: () => void = () => {};
beforeEach(() => {
  restoreLayout = fakeLayout();
});
afterEach(() => {
  cleanup();
  restoreLayout();
});

const WORK: ThreadEvent = {
  kind: "history",
  session: { session_id: "s", resumed: true },
  messages: [
    { role: "user", content: "Look" },
    { role: "assistant", content: [{ type: "toolCall", id: "a", name: "bash", arguments: { command: "ls" } }] },
    {
      role: "toolResult",
      toolCallId: "a",
      toolName: "bash",
      isError: false,
      content: [{ type: "text", text: "packages" }],
    },
  ],
};

function setup(storage = new MemoryStorage()) {
  const base = testHost(undefined, {
    importer: () => new Promise<unknown>(() => {}),
    reportTimers: new ManualTimers(),
    noticeTimers: new ManualTimers(),
    storage,
  });
  base.client.answers.set("widgets.report", () => ({}));
  base.client.answers.set("thread.models", () => ({ models: [] }));
  base.client.answers.set("harnesses.list", () => ({ profiles: [] }));
  const rendered = renderWithHost(<Frame registry={BUILTIN_WIDGETS} now={() => 0} />, base);
  rendered.client.connected();
  rendered.client.index({ workspaces: [workspace("w1")], threads: [thread("t1", "Alpha", "w1")] });
  act(() => rendered.host.window.set(SELECTED_THREAD, "t1"));
  rendered.client.thread("t1", [WORK]);
  rendered.client.views("w1", {});
  rendered.flush();
  const run = (line: string) => {
    act(() => {
      const [name = "", ...args] = line.split(" ");
      expect(rendered.host.commands.run(rendered.host.commands.resolve(name)?.id ?? name, args)).toBe(true);
    });
    rendered.flush();
  };
  return { ...rendered, run, user: userEvent.setup() };
}

const inChat = (testId: string) => within(screen.getByTestId("thread")).queryAllByTestId(testId).length;

// spec: UI-2132
test("the palette suggests Show I/O, which switches the chat to cards and back, and a reload keeps it", async () => {
  const storage = new MemoryStorage();
  const { host, run, user, flush } = setup(storage);
  const pick = async (title: string) => {
    run("palette.open");
    const suggested = within(screen.getByTestId("commands-sheet")).getByText(title).closest("[role=option]");
    await user.click(suggested as Element);
    flush();
    expect(screen.queryAllByTestId("commands-sheet")).toHaveLength(0);
  };
  expect([inChat("steps"), inChat("tool-card")]).toEqual([1, 0]);
  await pick("Show I/O");
  expect([inChat("steps"), inChat("tool-card")]).toEqual([0, 1]);

  cleanup();
  const again = setup(storage);
  expect(again.host.window.get(SHOW_IO)).toBe(true);
  expect([inChat("steps"), inChat("tool-card")]).toEqual([0, 1]);
  expect(host.window.get(SHOW_IO)).toBe(true);
});

// spec: UI-2132
test(":io switches, :io on and :io off set", () => {
  const { host, run } = setup();
  const after = (line: string) => {
    run(line);
    return [host.window.get(SHOW_IO), host.commands.resolve("io")?.title];
  };
  expect(after("io off")).toEqual([false, "Show I/O"]);
  expect(after("io on")).toEqual([true, "Hide I/O"]);
  expect(after("io on")).toEqual([true, "Hide I/O"]);
  expect(after("io")).toEqual([false, "Show I/O"]);
  expect(after("io")).toEqual([true, "Hide I/O"]);
});

// spec: UI-2133
test(":thinking opens the whole conversation as a tab beside the chat, which keeps its squares", async () => {
  const { host, run, user } = setup();
  const tabs = () => [...document.querySelectorAll<HTMLElement>('[data-slot="main"] [role="tab"]')];
  run("thinking");
  expect(tabs().map((tab) => [tab.textContent, tab.getAttribute("aria-selected")])).toEqual([
    ["Chat", "false"],
    ["Thinking", "true"],
  ]);
  const thinking = screen.getByTestId("thinking-view");
  expect(within(thinking).getAllByTestId("tool-card")).toHaveLength(1);
  expect(host.window.get(SHOW_IO)).toBe(false);
  await user.click(tabs()[0] as HTMLElement);
  expect([inChat("steps"), inChat("tool-card")]).toEqual([1, 0]);
});
