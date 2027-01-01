/** UI-1775..1779. Keyboard and pointer journeys through a rendered frame and a real command registry. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import type { HarnessIdentity, PaletteData } from "@omfp/protocol";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  DRAFT_MESSAGE,
  DRAFT_THREAD,
  draftKey,
  SCOPE_ATTRIBUTE,
  SELECTED_THREAD,
  useCommand,
  type WidgetComponent,
} from "../../src/sdk/index.ts";
import { WORKSPACE_APP } from "../../src/sdk/keys.ts";
import type { WidgetRegistry } from "../../src/view/resolve.ts";
import { thread, workspace } from "../support/fixtures.ts";
import { Frame } from "../support/flavor-frame.tsx";
import { renderWithHost, testHost } from "../support/host.tsx";
import { installResizeObserver, resize } from "../support/resize.ts";

let restore = () => {};
beforeEach(() => {
  restore = installResizeObserver();
});
afterEach(() => {
  cleanup();
  restore();
  document.head.innerHTML = "";
});
const action = {
  id: "ping",
  title: "Quick ping",
  command: "demo.ping",
  args: ["blue sky"],
  pinned: true,
  shortcuts: [{ keys: "Space z u", mode: "normal" }],
} as const;
const palette: PaletteData = { actions: [action], revision: "01MAN6MF90FE3WXFKD3HT7M9M3", canUndo: true };

const calls: (readonly string[])[] = [];
function Demo() {
  useCommand({
    id: "demo.ping",
    title: "Ping the demo",
    aliases: ["pinger"],
    run: (args) => {
      calls.push(args);
    },
  });
  useCommand({
    id: "demo.local",
    title: "Local edit",
    scope: "demo",
    run: () => {
      calls.push(["local"]);
    },
  });
  return (
    <div className="omfp-transcript" {...{ [SCOPE_ATTRIBUTE]: "demo" }}>
      <textarea aria-label="Draft" defaultValue="unsent" />
      <p>Swipe on this message</p>
      <pre>Scrollable code</pre>
      <div className="omfp-deck__card">Review card</div>
    </div>
  );
}

function setup(data?: PaletteData, harness?: HarnessIdentity) {
  calls.length = 0;
  const registry: WidgetRegistry = new Map<string, WidgetComponent>([
    ["omfp:chat", Demo],
    ["omfp:header", () => null],
    ["omfp:workspace", () => null],
  ]);
  const host = testHost(undefined, { importer: () => new Promise<unknown>(() => {}) });
  host.client.answers.set("widgets.report", () => ({}));
  host.client.answers.set("settings.set", () => ({}));
  const t = renderWithHost(<Frame registry={registry} now={() => 0} />, host);
  t.client.connected();
  t.client.index({
    workspaces: [{ ...workspace("w1"), name: "Maple" }],
    threads: [
      thread("t1", "First thread", "w1", harness ? { harness, agentMethods: [] } : {}),
      thread("t2", "Another chat", "w1"),
    ],
  });
  act(() => t.host.window.set(SELECTED_THREAD, "t1"));
  t.client.thread("t1", []);
  t.client.views("w1", data ? { palette: data } : {});
  t.flush();
  resize(screen.getByTestId("app"), 1360);
  return { ...t, calls, user: userEvent.setup() };
}
const open = () => fireEvent.keyDown(document.activeElement ?? document.body, { key: "k", metaKey: true });
const input = () => screen.getByTestId("commands-search") as HTMLInputElement;
const enter = () => fireEvent.keyDown(input(), { key: "Enter" });
function type(value: string) {
  fireEvent.change(input(), { target: { value } });
}
const dialog = () => screen.getByTestId("commands-sheet");

// spec: UI-1776
test("the visible opener, Ctrl K, Meta K and Shift P support modal focus, IME, empty Enter and cancellation", async () => {
  const { user, calls } = setup();
  await user.click(screen.getByTestId("palette-open"));
  expect(document.activeElement).toBe(input());
  enter();
  expect(dialog()).toBeDefined();
  await user.keyboard("{Escape}");
  expect(screen.queryByTestId("commands-sheet")).toBeNull();
  fireEvent.keyDown(document.body, { key: "k", ctrlKey: true, isComposing: true });
  expect(screen.queryByTestId("commands-sheet")).toBeNull();
  fireEvent.keyDown(document.body, { key: "k", ctrlKey: true });
  expect(document.activeElement).toBe(input());
  await user.keyboard("{Escape}");
  const draft = screen.getByLabelText("Draft") as HTMLTextAreaElement;
  act(() => draft.focus());
  draft.setSelectionRange(2, 4);
  fireEvent.keyDown(draft, { key: "k", ctrlKey: true });
  expect(screen.queryByTestId("commands-sheet")).toBeNull();
  for (const modifier of [{ ctrlKey: true }, { metaKey: true }]) {
    fireEvent.keyDown(draft, { key: "P", shiftKey: true, ...modifier });
    type("local edit");
    expect(input().getAttribute("aria-activedescendant")).toBeTruthy();
    fireEvent.keyDown(input(), { key: "Enter", isComposing: true });
    expect(dialog()).toBeDefined();
    await user.keyboard("{Escape}");
    expect(document.activeElement).toBe(draft);
  }
  open();
  type("local edit");
  enter();
  expect(screen.queryByTestId("commands-sheet")).toBeNull();
  expect(calls).toEqual([["local"]]);
  await waitFor(() => expect(document.activeElement === draft).toBe(true));
  expect([document.activeElement === draft, draft.value, draft.selectionStart, draft.selectionEnd]).toEqual([
    true,
    "unsent",
    2,
    4,
  ]);
});

// spec: UI-1789, UI-1776
test("the keyboard can return to Commands and a pointer can return to the original draft", async () => {
  const { user, calls } = setup(palette);
  const button = screen.getByTestId("palette-open");
  act(() => button.focus());
  await user.keyboard(" ");
  expect(document.activeElement === input()).toBe(true);
  await user.keyboard("{Escape}");
  await waitFor(() => expect(document.activeElement === button).toBe(true));
  const draft = screen.getByLabelText("Draft") as HTMLTextAreaElement;
  act(() => draft.focus());
  draft.setSelectionRange(1, 4);
  await user.click(button);
  expect(document.activeElement === input()).toBe(true);
  await user.keyboard("{Escape}");
  await waitFor(() => expect(document.activeElement === draft).toBe(true));
  expect([draft.value, draft.selectionStart, draft.selectionEnd]).toEqual(["unsent", 1, 4]);
  expect(calls).toEqual([]);
});

// spec: UI-1775, UI-1776, UI-1778
test("keyboard and pointer use the active preset, its literal arguments, and the actual live shortcuts", async () => {
  const { calls, client, user, flush } = setup(palette);
  open();
  const row = within(dialog()).getByText("Quick ping");
  expect(dialog().textContent).toContain('demo.ping "blue sky"');
  expect(dialog().textContent).toContain("spc z u");
  await user.click(row);
  expect(calls).toEqual([["blue sky"]]);
  for (const key of [" ", "z", "u"]) fireEvent.keyDown(document.body, { key });
  expect(calls).toHaveLength(2);
  open();
  fireEvent.keyDown(input(), { key: "ArrowDown" });
  enter();
  expect(calls).toHaveLength(3);
  open();
  type("pinger");
  enter();
  expect(calls.at(-1)).toEqual([]);
  open();
  type("quick ping");
  act(() => client.viewsEvents("w1", { kind: "views_keymap", keymap: [], palette: { ...palette, actions: [] } }));
  flush();
  expect(screen.queryByText("Quick ping")).toBeNull();
  enter();
  expect(calls).toHaveLength(4);
  expect(dialog()).toBeDefined();
  await user.keyboard("{Escape}");
  open();
  type(":theme");
  enter();
  expect((screen.getByTestId("command-line-input") as HTMLInputElement).value).toBe("theme ");
});

// spec: UI-1775, UI-1776, UI-1777
test("switching chat while the palette is open cannot send the old command to the new chat", () => {
  const { host, calls } = setup(palette);
  open();
  type("Quick ping");
  expect(dialog().textContent).toContain("Quick ping");
  act(() => host.window.set(SELECTED_THREAD, "t2"));
  expect(screen.queryByTestId("commands-search") === null).toBe(true);
  expect(calls).toEqual([]);
});

// spec: UI-1776, UI-1778
test("a live rebind cannot turn a highlighted preset into a different operation on Enter", () => {
  const { client, flush, calls } = setup(palette);
  open();
  type("Quick ping");
  expect(input().getAttribute("aria-activedescendant")).toBeTruthy();
  act(() =>
    client.viewsEvents("w1", {
      kind: "views_keymap",
      keymap: [],
      palette: { ...palette, revision: "01MAN6MG7YB7E1RMM91XY1CYQX", actions: [{ ...action, args: ["replacement"] }] },
    }),
  );
  flush();
  enter();
  expect(calls).toEqual([]);
  expect(dialog().textContent).toContain("replacement");
  fireEvent.keyDown(input(), { key: "ArrowDown" });
  enter();
  expect(calls).toEqual([["replacement"]]);
});

// spec: UI-1777
test("conversation hits respect current search results, late replies and an explicit choice of thread", async () => {
  const { host, client } = setup();
  open();
  type('@ "older question"');
  await waitFor(() => expect(client.callsTo("threads.search")).toHaveLength(1));
  type('@ "newer question"');
  await waitFor(() => expect(client.callsTo("threads.search")).toHaveLength(2));
  const [first, second] = client.callsTo("threads.search");
  expect(second?.params).toEqual({ query: "newer question" });
  await act(async () => second?.resolve({ results: [{ threadId: "t2", snippet: "a newer question" }] }));
  await act(async () => first?.resolve({ results: [{ threadId: "t1", snippet: "an older question" }] }));
  expect(dialog().textContent).toContain("a newer question");
  expect(dialog().textContent).not.toContain("an older question");
  expect(host.window.get(SELECTED_THREAD)).toBe("t1");
  enter();
  expect(host.window.get(SELECTED_THREAD)).toBe("t2");
});

// spec: UI-1778
test("inspecting a blocked shortcut and undoing uses the revision shown, without losing the user's work on conflict", async () => {
  const { user, client, host } = setup({
    ...palette,
    actions: [{ ...action, shortcuts: [{ mode: "normal", keys: "i" }] }],
  });
  act(() => {
    expect(host.commands.run("shortcuts")).toBe(true);
  });
  expect(dialog().textContent).toContain("composer.focus");
  expect(dialog().textContent).toContain("palette_list");
  expect(dialog().textContent).toContain("palette_edit");
  await user.click(within(dialog()).getByRole("button", { name: /Undo last change/ }));
  const attempt = client.callsTo("palette.edit")[0];
  expect(attempt?.params).toEqual({ workspaceId: "w1", expected: palette.revision, change: { kind: "undo" } });
  await act(async () => attempt?.reject(new Error("conflict")));
  expect(await within(dialog()).findByRole("alert")).toBeDefined();
  expect(dialog().textContent).toContain("Quick ping");
  expect(host.commands.resolve("quick.ping")).toBeDefined();
});

const tools = {
  id: "Studio",
  kind: "codex",
  node: "Mac",
  account: "local",
  checksLogin: false,
  access: "full",
  tools: "omfp",
} as const;
const nativeOnly = { ...tools, id: "Plain", tools: "native" } as const;
const studio = { offer: "e".repeat(64), identity: tools };
async function customize(harness: HarnessIdentity) {
  const t = setup(palette, harness);
  t.client.answers.set("harnesses.list", () => ({
    profiles: [{ offer: "a".repeat(64), identity: nativeOnly }, studio],
  }));
  act(() => {
    t.host.commands.run("shortcuts");
  });
  const area = await screen.findByRole("textbox", { name: "What should change?" });
  fireEvent.change(area, { target: { value: "Pin my dashboard on Space z d" } });
  return t;
}

// spec: UI-1784
test("Customize prepares a request in the tools chat, keeps concurrent edits and never submits it", async () => {
  const { host, user, client } = await customize(tools);
  const review = screen.getByRole("button", { name: "Review in chat" });
  const slot = draftKey("t1");
  act(() => host.window.set(slot, { text: "an unsent thought", images: [], pastes: [] }));
  await user.click(review);
  expect(host.window.get(slot).text).toBe("an unsent thought");
  expect(dialog().textContent).toContain("already has a draft");
  act(() => host.window.reset(slot));
  await user.click(review);
  expect(screen.queryByTestId("commands-sheet")).toBeNull();
  const note = host.window.get(slot).text;
  expect(note).toContain("Pin my dashboard on Space z d");
  expect(note).toContain("palette_list");
  expect(note).toContain("palette_edit");
  expect(note).not.toContain("From another chat");
  expect(host.window.get(SELECTED_THREAD)).toBe("t1");
  for (const method of ["thread.prompt", "palette.edit", "harnesses.create"] as const)
    expect(client.callsTo(method)).toHaveLength(0);
});

// spec: UI-1784
test("a native-only chat requires an explicit tools profile, keeps its own draft and sends nothing", async () => {
  const { host, user, client } = await customize(nativeOnly);
  act(() => host.window.set(draftKey("t1"), { text: "keep this", images: [], pastes: [] }));
  expect(dialog().textContent).toContain("native tools only");
  const button = screen.getByRole("button", { name: "Review in chat" });
  expect(button.hasAttribute("disabled")).toBe(true);
  await user.click(within(screen.getByTestId("palette-destination")).getByRole("button"));
  const option = await screen.findByRole("option", { name: /Studio.*Full YOLO/ });
  expect(screen.queryByRole("option", { name: /Plain/ })).toBeNull();
  await user.click(option);
  await user.click(button);
  expect(host.window.get(DRAFT_THREAD)).toEqual({ workspaceId: "w1", harness: studio });
  expect(host.window.get(SELECTED_THREAD)).toBeUndefined();
  expect(host.window.get(DRAFT_MESSAGE).text).toContain("Pin my dashboard");
  expect(host.window.get(draftKey("t1")).text).toBe("keep this");
  for (const method of ["thread.prompt", "palette.edit", "threads.create", "harnesses.create"] as const)
    expect(client.callsTo(method)).toHaveLength(0);
});

// spec: UI-1784
test("a new palette request cannot displace an existing new-thread draft", async () => {
  const { host, user } = await customize(nativeOnly);
  await user.click(within(screen.getByTestId("palette-destination")).getByRole("button"));
  await user.click(await screen.findByRole("option", { name: /Studio.*Full YOLO/ }));
  act(() => {
    host.window.set(DRAFT_THREAD, { workspaceId: "w1", model: "old" });
    host.window.set(DRAFT_MESSAGE, { text: "existing", images: [], pastes: [] });
  });
  await user.click(screen.getByRole("button", { name: "Review in chat" }));
  expect(dialog().textContent).toContain("already has a draft");
  expect(host.window.get(DRAFT_THREAD)?.model).toBe("old");
  expect(host.window.get(DRAFT_MESSAGE).text).toBe("existing");
  expect(host.window.get(SELECTED_THREAD)).toBe("t1");
});

// spec: UI-1784
test("a profile withdrawn during review cannot create a stale draft or fall back to Pi", async () => {
  const { host, user, client } = await customize(nativeOnly);
  await user.click(within(screen.getByTestId("palette-destination")).getByRole("button"));
  await user.click(await screen.findByRole("option", { name: /Studio.*Full YOLO/ }));
  client.answers.set("harnesses.list", () => ({ profiles: [] }));
  await user.click(screen.getByRole("button", { name: "Review in chat" }));
  expect(host.window.get(SELECTED_THREAD)).toBe("t1");
  expect(host.window.get(DRAFT_THREAD)).toBeUndefined();
  expect((await within(dialog()).findByRole("alert")).textContent).toContain("destination changed");
  expect((within(dialog()).getByRole("textbox") as HTMLTextAreaElement).value).toContain("Pin my dashboard");
  expect(client.callsTo("threads.create")).toHaveLength(0);
});

// spec: UI-1784
test("closing the palette cancels a late profile check before any draft is written", async () => {
  const { host, user, client } = await customize(nativeOnly);
  await user.click(within(screen.getByTestId("palette-destination")).getByRole("button"));
  await user.click(await screen.findByRole("option", { name: /Studio.*Full YOLO/ }));
  client.answers.delete("harnesses.list");
  await user.click(screen.getByRole("button", { name: "Review in chat" }));
  expect(client.callsTo("harnesses.list")).toHaveLength(2);
  await user.click(screen.getByTestId("sheet-close"));
  await act(async () =>
    client
      .callsTo("harnesses.list")
      .at(-1)
      ?.resolve({ profiles: [studio] }),
  );
  expect(host.window.get(DRAFT_THREAD)).toBeUndefined();
  expect(host.window.get(SELECTED_THREAD)).toBe("t1");
});

// spec: UI-1785
test("only a deliberate single-finger swipe on phone chat text opens Commands", () => {
  const { host } = setup();
  const message = screen.getByText("Swipe on this message");
  function swipe(target: HTMLElement, x = 140, y = 10, cancel?: "cancel" | "pinch" | "changed") {
    const point = { clientX: x, clientY: 100, identifier: 1 };
    fireEvent.touchStart(target, { touches: [point] });
    if (cancel === "cancel") fireEvent.touchCancel(target);
    if (cancel === "pinch") fireEvent.touchStart(target, { touches: [point, { ...point, identifier: 2 }] });
    if (cancel === "changed") act(() => host.window.set(SELECTED_THREAD, "t2"));
    fireEvent.touchEnd(target, { touches: [], changedTouches: [{ ...point, clientX: x + 90, clientY: 100 + y }] });
  }
  swipe(message);
  expect(screen.queryByTestId("commands-sheet")).toBeNull();
  resize(screen.getByTestId("app"), 390);
  swipe(message, 12);
  swipe(message, 125, 70);
  swipe(message, 125, 10, "cancel");
  swipe(message, 125, 10, "pinch");
  swipe(screen.getByLabelText("Draft"));
  swipe(screen.getByText("Review card"));
  swipe(screen.getByText("Scrollable code"));
  swipe(message, 125, 10, "changed");
  expect(screen.queryByTestId("commands-sheet")).toBeNull();
  act(() => host.window.set(SELECTED_THREAD, "t1"));
  swipe(screen.getByText("Swipe on this message"));
  expect(dialog()).toBeDefined();
  expect(document.activeElement === input()).toBe(false);
  expect(calls).toHaveLength(0);
});

// spec: UI-1779
test("phone palette dismisses on a pull from its handle, leaving the chat untouched", async () => {
  const { user, host } = setup();
  resize(screen.getByTestId("app"), 390);
  await user.click(screen.getByTestId("area-action"));
  const handle = within(dialog()).getByTestId("palette-grip");
  fireEvent.pointerDown(handle, { clientY: 20, clientX: 10, pointerId: 1, pointerType: "touch" });
  fireEvent.pointerUp(handle, { clientY: 130, clientX: 14, pointerId: 1, pointerType: "touch" });
  expect(screen.queryByTestId("commands-sheet")).toBeNull();
  expect(host.window.get(SELECTED_THREAD)).toBe("t1");
});
// spec: UI-2158
test("palette retains workspace and relative age alongside conversation snippets and loads more chats on scroll", async () => {
  const { client, flush } = setup();
  const many = Array.from({ length: 65 }, (_, i) =>
    thread(`chat-${i}`, `Chat topic ${i}`, "w1", { updatedAt: Date.now() - (65 - i) * 60_000 }),
  );
  act(() => {
    client.index({
      workspaces: [{ ...workspace("w1"), name: "Maple" }],
      threads: many,
    });
    flush();
  });
  open();
  type("@");
  // Initially paged at 40 rows; scrolling near the bottom loads the rest progressively.
  expect(within(dialog()).getAllByTestId("commands-row")).toHaveLength(40);
  expect(within(dialog()).getAllByTestId("palette-thread-age").length).toBeGreaterThan(0);
  const listbox = within(dialog()).getByRole("listbox");
  Object.defineProperty(listbox, "scrollHeight", { configurable: true, value: 2000 });
  Object.defineProperty(listbox, "clientHeight", { configurable: true, value: 400 });
  Object.defineProperty(listbox, "scrollTop", { configurable: true, writable: true, value: 1550 });
  fireEvent.scroll(listbox);
  expect(within(dialog()).getAllByTestId("commands-row")).toHaveLength(65);

  // Conversation hit retains the workspace label alongside the returned snippet.
  type("@kubernetes");
  await waitFor(() => expect(client.callsTo("threads.search")).toHaveLength(1));
  await act(async () =>
    client.callsTo("threads.search")[0]?.resolve({
      results: [{ threadId: "chat-0", snippet: "…checked kubernetes rollout…" }],
    }),
  );
  expect(dialog().textContent).toContain("Maple");
  expect(dialog().textContent).toContain("…checked kubernetes rollout…");
});

// spec: UI-2195
test("searching and choosing a workspace in the palette opens its latest active chat or a new draft, and is hidden in standalone views", async () => {
  const { host, client, flush, user } = setup();
  const w1 = { ...workspace("w1"), name: "Maple", position: 0 };
  const w2 = {
    ...workspace("w2"),
    name: "Birch",
    position: 1,
    folders: [{ name: "mobile-shell", path: "/work/w2/mobile-shell" }],
  };
  const w3 = { ...workspace("w3"), name: "Okashi Tech", position: 2 };
  const w4 = { ...workspace("w4"), name: "Empty Lab", position: 3 };
  act(() => {
    client.index({
      workspaces: [w1, w2, w3, w4],
      threads: [
        thread("t1", "First thread", "w1", { updatedAt: 100 }),
        thread("t2", "Second maple chat", "w1", { updatedAt: 200 }),
        thread("t3", "Latest birch chat", "w2", { updatedAt: 500 }),
        thread("t4", "Older birch chat", "w2", { updatedAt: 300 }),
        thread("t5", "Archived birch chat", "w2", { updatedAt: 900, archivedAt: 900 }),
        thread("t6", "Silent helper", "w2", { updatedAt: 950, ephemeral: true }),
        thread("t7", "Readonly subagent", "w2", { updatedAt: 980, readOnly: true, parentThreadId: "t3" }),
        thread("t8", "Archived okashi chat", "w3", { updatedAt: 1000, archivedAt: 1000 }),
      ],
    });
    flush();
  });

  // Searching a workspace name selects the workspace first and opens its latest active chat.
  open();
  type("Birch");
  expect(dialog().textContent).toContain("Workspace · Latest birch chat");
  expect(within(dialog()).getAllByTestId("palette-workspace-age").length).toBeGreaterThan(0);
  enter();
  expect(screen.queryByTestId("commands-sheet")).toBeNull();
  expect(host.window.get(SELECTED_THREAD)).toBe("t3");

  // Searching with the "workspace" keyword finds an archived-only workspace and opens a new draft in it.
  open();
  type("workspace okashi");
  expect(dialog().textContent).toContain("Okashi Tech");
  expect(dialog().textContent).toContain("Workspace · New chat");
  enter();
  expect(screen.queryByTestId("commands-sheet")).toBeNull();
  expect(host.window.get(SELECTED_THREAD)).toBeUndefined();
  expect(host.window.get(DRAFT_THREAD)?.workspaceId).toBe("w3");

  // Clicking the Workspaces shelf lists all workspaces in recency/position order; choosing an empty one opens a draft.
  open();
  await user.click(within(dialog()).getByRole("button", { name: "Workspaces" }));
  expect(
    within(dialog())
      .getAllByTestId("commands-row")
      .map((row) => row.dataset.workspace),
  ).toEqual(["w2", "w1", "w3", "w4"]);
  await user.click(within(dialog()).getByText("Empty Lab"));
  expect(screen.queryByTestId("commands-sheet")).toBeNull();
  expect(host.window.get(SELECTED_THREAD)).toBeUndefined();
  expect(host.window.get(DRAFT_THREAD)?.workspaceId).toBe("w4");

  // Choosing a workspace checks the live index, so a chat arriving while the palette is open wins.
  open();
  type("Birch");
  act(() => {
    client.index({
      workspaces: [w1, w2, w3, w4],
      threads: [
        thread("t1", "First thread", "w1", { updatedAt: 100 }),
        thread("t3", "Latest birch chat", "w2", { updatedAt: 500 }),
        thread("t9", "Brand new birch chat", "w2", { updatedAt: 2000 }),
      ],
    });
    flush();
  });
  enter();
  expect(host.window.get(SELECTED_THREAD)).toBe("t9");

  // Standalone views stay within their context: no Workspaces shelf and no workspace results.
  act(() => host.window.set(WORKSPACE_APP, { workspaceId: "w1", viewId: "default" }));
  flush();
  open();
  expect(within(dialog()).queryByRole("button", { name: "Workspaces" })).toBeNull();
  type("Birch");
  expect(dialog().textContent).not.toContain("Workspace ·");
  await user.keyboard("{Escape}");
});
