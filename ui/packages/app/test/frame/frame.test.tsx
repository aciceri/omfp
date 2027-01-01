/** L4: the frame (banner, views, keymap, `:` line, theme, live region, notifications, dialogs) over a fake client. */

import { afterEach, beforeEach, describe, expect, jest, spyOn, test } from "bun:test";
import { CallError, type CallMethod } from "@omfp/client";
import { ERROR_TOAST_MS } from "@omfp/kit";
import type { BuiltinTheme, Settings, ThreadSummary, ViewsState } from "@omfp/protocol";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import AreasWidget from "../../../flavor/src/widgets/areas/index.tsx";
import ViewsWidget from "../../../flavor/src/widgets/views/index.tsx";
import { Frame as CoreFrame, type FrameProps } from "../../src/frame/frame.tsx";
import { LOGIN_RUN } from "../../src/frame/login.tsx";
import type { NotificationPort } from "../../src/frame/notifications.ts";
import { PeerSessions } from "../../src/frame/peer-actions.ts";
import { useRemoteWorkspaces } from "../../src/frame/remote.tsx";
import { COARSE_POINTER, SHORT_TOUCH_SCREEN } from "../../src/frame/responsive.ts";
import { Toasts } from "../../src/frame/status.tsx";
import {
  chooseView,
  currentWorkspaceId,
  DRAFT_MESSAGE,
  DRAFT_THREAD,
  ERRORS,
  type FilePoll,
  FOCUS_COMPOSER,
  FRAME_LAYOUT,
  type KeyValueStorage,
  MESSAGES,
  NOTICES,
  type Notice,
  type OmfpHost,
  OPEN_BACKGROUND_JOB,
  REVEAL_WIDGET,
  reportError,
  SELECTED_THREAD,
  ShellSlot,
  SUCCESSES,
  threadActions,
  useCommand,
  useNotify,
  type WidgetComponent,
} from "../../src/sdk/index.ts";
import { VIEW_CHOICES } from "../../src/sdk/keys.ts";
import { WindowStore } from "../../src/sdk/window-store.ts";
import { markTabEdges } from "../../src/view/render.tsx";
import type { WidgetRegistry } from "../../src/view/resolve.ts";
import { SIDE_COLLAPSED } from "../../src/view/side.ts";
import { DEFAULT_MANIFEST } from "../../src/view/views.ts";
import { COLLAPSED_WORKSPACES } from "../../src/widgets/threads/index.ts";
import { FLAVOR_SETTINGS, thread, workspace } from "../support/fixtures.ts";
import { Frame } from "../support/flavor-frame.tsx";
import { type FakeClient, ManualTimers, released, renderWithHost, testHost } from "../support/host.tsx";
import { installResizeObserver, resize } from "../support/resize.ts";

afterEach(() => {
  cleanup();
  document.head.innerHTML = "";
  delete document.documentElement.dataset.colorScheme;
  delete document.documentElement.dataset.density;
  delete document.documentElement.dataset.motion;
  delete document.documentElement.dataset.skin;
  delete document.documentElement.dataset.theme;
  document.documentElement.removeAttribute("style");
});

const stub =
  (name: string): WidgetComponent =>
  () => <p data-testid={`stub-${name}`}>{name}</p>;

const registry: WidgetRegistry = new Map<string, WidgetComponent>([
  ["omfp:header", stub("header")],
  ["omfp:chat", stub("chat")],
  ["omfp:workspace", stub("workspace")],
  ["omfp:transcript", stub("transcript")],
]);

/** A widget drawing the rail slot, as the chat does (UI-1250). */
const RailHost: WidgetComponent = () => (
  <div data-testid="rail-host">
    <ShellSlot slot="transcriptRail" />
  </div>
);

/** A text field `i` (`composer.focus`) focuses. */
const StubComposer: WidgetComponent = () => {
  useCommand({ id: "composer.focus", title: "Focus", run: () => document.getElementById("stub-input")?.focus() });
  return <textarea id="stub-input" data-testid="stub-input" />;
};

/** A widget that notifies through the SDK (UI-194, UI-1017). */
const Notifying: WidgetComponent = () => {
  const notify = useNotify();
  return (
    <button
      type="button"
      onClick={() => notify({ title: "Build", body: "is green", threadId: "t2", tag: "ci", urgency: "high" })}
    >
      notify
    </button>
  );
};

const threads: ThreadSummary[] = [thread("t1", "checkout", "w1"), thread("t2", "flaky", "w1")];

function setup(
  props: FrameProps = {},
  connect = true,
  options: { storage?: KeyValueStorage; filePoll?: FilePoll } = {},
) {
  // Module widgets (workspace overrides) stay loading: these tests are about the frame.
  const timers = new ManualTimers();
  const noticeTimers = new ManualTimers();
  const base = testHost(undefined, {
    importer: () => new Promise<unknown>(() => {}),
    reportTimers: timers,
    noticeTimers,
    ...options,
  });
  for (const method of [
    "threads.archive",
    "threads.delete",
    "settings.set",
    "widgets.report",
  ] as const satisfies readonly CallMethod[]) {
    base.client.answers.set(method, () => ({}));
  }
  let clock = 0;
  const test = renderWithHost(<Frame registry={registry} now={() => clock} {...props} />, base);
  if (connect) {
    test.client.connected();
    test.client.index({ workspaces: [workspace("w1"), workspace("w2")], threads });
  }
  test.flush();
  return {
    ...test,
    timers,
    noticeTimers,
    /** Runs the report timers and gives the `widgets.report` params sent so far, without the window state (UI-1160,
     * tested in window-requests.test.tsx). */
    reports: () => {
      timers.run();
      return test.client
        .callsTo("widgets.report")
        .map((call) => call.params as Record<string, unknown>)
        .map(({ window: _window, ...report }) => report);
    },
    user: userEvent.setup(),
    tick: (ms: number) => {
      clock += ms;
    },
  };
}

function press(key: string, init: KeyboardEventInit = {}): void {
  act(() => {
    fireEvent.keyDown(document.activeElement ?? document.body, { key, ...init });
  });
}

/** `matchMedia` answering `(prefers-reduced-motion: reduce)` from a switch the test flips; other queries never match. */
class SystemMotion {
  reduce = false;
  readonly listeners = new Set<() => void>();

  readonly matchMedia = (query: string): MediaQueryList => {
    const system = this;
    const list: Pick<MediaQueryList, "media" | "matches" | "addEventListener" | "removeEventListener"> = {
      media: query,
      get matches() {
        return query === "(prefers-reduced-motion: reduce)" && system.reduce;
      },
      addEventListener: (_type: string, listener: unknown) => system.listeners.add(listener as () => void),
      removeEventListener: (_type: string, listener: unknown) => system.listeners.delete(listener as () => void),
    };
    return list as MediaQueryList;
  };

  set(reduce: boolean): void {
    this.reduce = reduce;
    for (const listener of this.listeners) {
      listener();
    }
  }
}

/** The widgets the window shows: a `tabs` container's other tabs stay mounted, hidden (UI-400). */
function shownWidgets(): (string | undefined)[] {
  return screen
    .getAllByTestId("widget")
    .filter((widget) => widget.closest("[hidden]") === null && !widget.dataset.path?.startsWith("shell."))
    .map((widget) => widget.dataset.widget);
}

/** `matchMedia` answering the queries listed in `matching` (a screen's pointer and size); others never match. */
class SystemScreen {
  matching = new Set<string>();
  readonly listeners = new Set<() => void>();

  readonly matchMedia = (query: string): MediaQueryList => {
    const system = this;
    const list: Pick<MediaQueryList, "media" | "matches" | "addEventListener" | "removeEventListener"> = {
      media: query,
      get matches() {
        return system.matching.has(query);
      },
      addEventListener: (_type: string, listener: unknown) => system.listeners.add(listener as () => void),
      removeEventListener: (_type: string, listener: unknown) => system.listeners.delete(listener as () => void),
    };
    return list as MediaQueryList;
  };

  set(...matching: string[]): void {
    this.matching = new Set(matching);
    for (const listener of this.listeners) {
      listener();
    }
  }
}

/** Selects `t1` (workspace `w1`) and answers its views topic with `state`. */
function inWorkspace(
  state: Partial<ViewsState> = {},
  props: FrameProps = {},
  options: { storage?: KeyValueStorage; filePoll?: FilePoll } = {},
) {
  const test = setup(props, true, options);
  act(() => test.host.window.set(SELECTED_THREAD, "t1"));
  test.client.views("w1", state);
  test.flush();
  return test;
}

/** Selects `threadId`. */
function select(test: { host: OmfpHost; flush: () => void }, threadId: string | undefined): void {
  act(() => test.host.window.set(SELECTED_THREAD, threadId));
  test.flush();
}

function remoteActions(archived = false) {
  const peer = testHost(undefined, { peerWindow: new WindowStore() });
  peer.client.connected();
  peer.client.index({
    workspaces: [workspace("w1")],
    threads: [thread("t1", "Publish", "w1", archived ? { archivedAt: 10 } : {}), thread("t2", "Next", "w1")],
  });
  peer.client.views("w1", {});
  peer.flush();
  const close = jest.fn();
  let poll!: () => void;
  const local = inWorkspace(
    {},
    { openPeer: () => ({ host: peer.host, close }) },
    {
      filePoll: (check) => {
        poll = check;
        return () => {};
      },
    },
  );
  local.client.answers.set("user.call", () => ({
    ...imported,
    threads: imported.threads.map((t) => ({ ...t, ...(archived ? { archivedAt: 10 } : {}) })),
  }));
  local.client.index({
    workspaces: [workspace("w1")],
    threads,
    settings: { ...FLAVOR_SETTINGS, remoteIndexes: ["remote.index.example"] },
  });
  local.flush();
  return { local, peer, close, poll };
}

// spec: UI-1730, AGT-424
test("background archive and delete reconcile finished children before polling", async () => {
  const { peer, local, poll } = remoteActions();
  const user = userEvent.setup();
  await screen.findByText("Publish");
  const child = thread("child", "Child", "w1", { parentThreadId: "t1" });
  peer.client.indexEvents({ kind: "thread_upserted", thread: child });
  local.client.answers.set("user.call", () => ({ ...imported, threads: [...imported.threads, child] }));
  await act(async () => poll());
  const archive = screen.getAllByTestId("remote-archive")[0];
  if (!archive) throw new Error("Missing archive");
  await user.click(archive);
  await act(async () => {
    peer.client.indexEvents(
      { kind: "thread_upserted", thread: thread("t1", "Publish", "w1", { archivedAt: 10 }) },
      { kind: "thread_upserted", thread: { ...child, archivedAt: 10 } },
    );
    peer.client.callsTo("threads.archive").at(-1)?.resolve({});
  });
  expect(screen.queryByText("Child")).toBeNull();
  await user.click(screen.getByTestId("remote-archived-toggle"));
  expect(screen.getByText("Child")).toBeDefined();
  const remove = screen.getAllByTestId("remote-delete")[0];
  if (!remove) throw new Error("Missing delete");
  await user.click(remove);
  await act(async () => {
    peer.client.indexEvents({ kind: "thread_removed", threadId: "child" }, { kind: "thread_removed", threadId: "t1" });
    peer.client.callsTo("threads.delete").at(-1)?.resolve({});
  });
  expect(screen.queryByTestId("remote-archived-toggle")).toBeNull();
});

// spec: UI-1730
test("confirmed background archive, restore and delete update before polling and a late poll cannot undo them", async () => {
  const { peer, local, poll } = remoteActions();
  const user = userEvent.setup();
  await screen.findByText("Publish");
  local.client.answers.delete("user.call");
  act(() => poll());
  const pending = local.client.callsTo("user.call").at(-1);
  const finish = async (method: "threads.archive" | "threads.unarchive" | "threads.delete", archivedAt?: number) => {
    await act(async () => {
      peer.client.indexEvents(
        method === "threads.delete"
          ? { kind: "thread_removed", threadId: "t1" }
          : { kind: "thread_upserted", thread: thread("t1", "Publish", "w1", { archivedAt: archivedAt ?? null }) },
      );
      peer.client.callsTo(method).at(-1)?.resolve({});
    });
  };
  await user.click(screen.getByTestId("remote-archive"));
  expect(screen.getByText("Publish")).toBeDefined();
  await finish("threads.archive", 20);
  expect(screen.queryByText("Publish")).toBeNull();
  await act(async () => pending?.resolve(imported));
  expect(screen.queryByText("Publish")).toBeNull();
  await user.click(screen.getByTestId("remote-archived-toggle"));
  await user.click(screen.getByTestId("remote-restore"));
  await finish("threads.unarchive");
  expect(screen.queryByTestId("remote-archived-toggle")).toBeNull();
  await user.click(screen.getByTestId("remote-archive"));
  await finish("threads.archive", 30);
  await user.click(screen.getByTestId("remote-delete"));
  await finish("threads.delete");
  expect(screen.queryByText("Publish")).toBeNull();
  expect(screen.queryByTestId("remote-archived-toggle")).toBeNull();
  expect(local.host.window.get(SELECTED_THREAD)).toBe("t1");
});

// spec: UI-1730, UI-1726
test("without live changes the offline list uses the daemon's last snapshot", async () => {
  const { local, poll } = remoteActions();
  await screen.findByText("Publish");
  local.client.answers.set("user.call", () => ({
    ...imported,
    online: false,
    threads: imported.threads.map((t) => ({ ...t, title: "Last seen" })),
  }));
  await act(async () => poll());
  expect(screen.getByText("Last seen").closest("button")?.disabled).toBe(true);
});

// spec: UI-1730, UI-1726
test("an offline poll disables the latest peer list without rolling it back", async () => {
  const { peer, local, poll } = remoteActions();
  fireEvent.click(await screen.findByText("Publish"));
  local.client.answers.delete("user.call");
  act(() => poll());
  peer.client.indexEvents({ kind: "thread_upserted", thread: thread("new", "Live addition", "w1") });
  peer.flush();
  await act(async () =>
    local.client
      .callsTo("user.call")
      .at(-1)
      ?.resolve({ ...imported, online: false }),
  );
  local.client.answers.set("user.call", () => ({ ...imported, online: false }));
  await act(async () => poll());
  const title = screen.getByText("Live addition");
  expect(title.closest("button")?.disabled).toBe(true);
  expect(screen.queryByTestId("remote-archive")).toBeNull();
});

// spec: UI-1730
test("the open peer publishes new threads and archives immediately, without leaking another workspace", async () => {
  const { peer } = remoteActions();
  fireEvent.click(await screen.findByText("Publish"));
  peer.client.indexEvents(
    { kind: "thread_upserted", thread: thread("new", "New imported thread", "w1") },
    { kind: "thread_upserted", thread: thread("other", "Not imported", "w2") },
    { kind: "thread_upserted", thread: thread("t1", "Publish", "w1", { archivedAt: 5 }) },
  );
  peer.flush();
  const sidebar = within(screen.getByTestId("left-column"));
  expect(sidebar.getByText("New imported thread")).toBeDefined();
  expect(sidebar.queryByText("Not imported")).toBeNull();
  expect(sidebar.queryByText("Publish")).toBeNull();
  expect(sidebar.getByTestId("remote-archived-toggle")).toBeDefined();
});

// spec: UI-1729, UI-026
test("middle click archives on an inactive import without changing the local selection, including a conflict retry", async () => {
  const { peer, local, close } = remoteActions();
  const title = await screen.findByText("Publish");
  fireEvent.mouseDown(title, { button: 1 });
  expect(peer.client.callsTo("threads.archive")).toHaveLength(0);
  fireEvent(title, new MouseEvent("auxclick", { button: 1, bubbles: true, cancelable: true }));
  await waitFor(() => expect(peer.client.callsTo("threads.archive")).toHaveLength(1));
  await act(async () =>
    peer.client.callsTo("threads.archive")[0]?.reject(
      new CallError({
        kind: "daemon",
        error: { code: "conflict", message: "busy", details: { children: [{ threadId: "child", title: "Scout" }] } },
      }),
    ),
  );
  const dialog = await screen.findByTestId("close-runs-dialog");
  expect(dialog.textContent).toContain("Publish");
  await userEvent.setup().click(within(dialog).getByTestId("close-runs-keep"));
  await waitFor(() =>
    expect(peer.client.callsTo("threads.archive")[1]?.params).toEqual({ threadId: "t1", jobs: "keep" }),
  );
  await act(async () => peer.client.callsTo("threads.archive")[1]?.resolve({}));
  expect(close).toHaveBeenCalledTimes(2);
  expect(local.client.callsTo("threads.archive")).toHaveLength(0);
  expect(local.host.window.get(SELECTED_THREAD)).toBe("t1");
  expect(screen.queryByTestId("peer-view")).toBeNull();
});

// spec: UI-1729, UI-026
test("the imported close button archives the visible thread and keeps its peer open on the next thread", async () => {
  const { peer, local, close } = remoteActions();
  fireEvent.click(await screen.findByText("Publish"));
  await userEvent.setup().click(screen.getByTestId("remote-archive"));
  expect(peer.client.callsTo("threads.archive")[0]?.params).toEqual({ threadId: "t1" });
  await act(async () => peer.client.callsTo("threads.archive")[0]?.resolve({}));
  expect(peer.host.window.get(SELECTED_THREAD)).toBe("t2");
  expect(local.host.commands.run("thread.archive")).toBe(false);
  expect(local.host.window.get(SELECTED_THREAD)).toBe("t1");
  expect(close).not.toHaveBeenCalled();
});

// spec: UI-1729
test("archived imports are newest first, independent of sidebar position", async () => {
  const { client, flush } = inWorkspace();
  client.answers.set("user.call", () => ({
    ...imported,
    threads: [10, 30, 20].map((archivedAt) => ({
      ...imported.threads[0],
      id: String(archivedAt),
      title: `Archived ${archivedAt}`,
      archivedAt,
    })),
  }));
  client.index({
    workspaces: [workspace("w1")],
    threads,
    settings: { ...FLAVOR_SETTINGS, remoteIndexes: ["remote.index.example"] },
  });
  flush();
  await userEvent.setup().click(await screen.findByTestId("remote-archived-toggle"));
  expect(screen.getAllByText(/^Archived \d+$/).map((el) => el.textContent)).toEqual([
    "Archived 30",
    "Archived 20",
    "Archived 10",
  ]);
});

// spec: UI-1729
test("a stale archived row cannot delete a thread restored on the peer", async () => {
  const { peer, close } = remoteActions(true);
  const user = userEvent.setup();
  await user.click(await screen.findByTestId("remote-archived-toggle"));
  peer.client.indexEvents({ kind: "thread_upserted", thread: thread("t1", "Publish", "w1") });
  await user.click(screen.getByTestId("remote-delete"));
  await waitFor(() => expect(close).toHaveBeenCalledTimes(1));
  expect(peer.client.callsTo("threads.delete")).toHaveLength(0);
});

// spec: UI-1729
test("a lost peer does not queue a sidebar action while the projection still looks online", async () => {
  const { peer } = remoteActions();
  fireEvent.click(await screen.findByText("Publish"));
  peer.client.model.setConnection({ kind: "reconnecting", attempt: 1, retryInMs: 1000, error: "lost" });
  fireEvent(
    screen.getByTestId("left-column").querySelector("[data-remote-thread]") as HTMLElement,
    new MouseEvent("auxclick", { button: 1, bubbles: true, cancelable: true }),
  );
  expect(peer.client.callsTo("threads.archive")).toHaveLength(0);
});

// spec: UI-1729, UI-790
test("copy starts the clipboard write before a background peer connects", async () => {
  const local = testHost();
  const peer = testHost(undefined, { peerWindow: new WindowStore() });
  const written: ClipboardItem[][] = [];
  const close = jest.fn();
  const previous = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { write: (items: ClipboardItem[]) => Promise.resolve(void written.push(items)) },
  });
  try {
    const row = { ...imported, method: "remote.index.example" };
    const threadRow = row.threads[0];
    if (!threadRow) throw new Error("Missing row");
    const copying = new PeerSessions().run(
      local.host,
      () => ({ host: peer.host, close }),
      row,
      threadRow,
      "copy",
      () => true,
    );
    expect(written).toHaveLength(1);
    expect(peer.client.subscribed).not.toContain("thread/t1");
    peer.client.connected();
    peer.client.index({ workspaces: [workspace("w1")], threads: [thread("t1", "Publish", "w1")] });
    peer.flush();
    await waitFor(() => expect(peer.client.subscribed).toContain("thread/t1"));
    peer.client.thread("t1", []);
    peer.flush();
    await copying;
    expect(await (await written[0]?.[0]?.getType("text/plain"))?.text()).toContain("Publish");
    expect(close).toHaveBeenCalledTimes(1);
  } finally {
    if (previous) Object.defineProperty(navigator, "clipboard", previous);
    else Reflect.deleteProperty(navigator, "clipboard");
  }
});

// spec: UI-1729
test("search reveals archived imports and the copy menu reads the peer conversation", async () => {
  const { peer, close } = remoteActions(true);
  const user = userEvent.setup();
  await screen.findByTestId("remote-archived-toggle");
  expect(screen.queryByText("Publish")).toBeNull();
  await user.type(screen.getByTestId("thread-filter"), "publ");
  const title = screen.getByText("Publish");
  fireEvent.contextMenu(title, { clientX: 5, clientY: 5 });
  await user.click(within(screen.getByTestId("context-menu")).getByText("Copy conversation"));
  await waitFor(() => expect(peer.client.subscribed).toContain("thread/t1"));
  peer.client.thread("t1", []);
  peer.flush();
  await waitFor(() => expect(close).toHaveBeenCalledTimes(1));
  expect(await navigator.clipboard.readText()).toContain("Publish");
});

// spec: UI-1729
test("a background action releases a peer that disconnects before supplying an index", async () => {
  const { peer, close } = remoteActions();
  await screen.findByText("Publish");
  peer.client.model.setConnection({ kind: "reconnecting", attempt: 1, retryInMs: 1000, error: "lost" });
  peer.client.notify();
  peer.flush();
  await userEvent.setup().click(screen.getByTestId("remote-archive"));
  await waitFor(() => expect(close).toHaveBeenCalledTimes(1));
  expect(peer.client.callsTo("threads.archive")).toHaveLength(0);
});

// spec: UI-1729, UI-026
test("an import groups archived threads with restore, context menu and permanent delete", async () => {
  const { peer, local } = remoteActions(true);
  const user = userEvent.setup();
  await user.click(await screen.findByTestId("remote-archived-toggle"));
  const title = screen.getByText("Publish");
  fireEvent.contextMenu(title, { clientX: 5, clientY: 5 });
  const menu = within(screen.getByTestId("context-menu"));
  expect(menu.getAllByRole("menuitem")).toHaveLength(3);
  await user.click(menu.getByText("Unarchive"));
  await waitFor(() => expect(peer.client.callsTo("threads.unarchive")[0]?.params).toEqual({ threadId: "t1" }));
  await act(async () => peer.client.callsTo("threads.unarchive")[0]?.reject(new Error("refused")));
  await user.click(screen.getByTestId("remote-delete"));
  await waitFor(() => expect(peer.client.callsTo("threads.delete")[0]?.params).toEqual({ threadId: "t1" }));
  await act(async () => peer.client.callsTo("threads.delete")[0]?.resolve({}));
  expect(local.client.callsTo("threads.delete")).toHaveLength(0);
  expect(local.client.callsTo("threads.unarchive")).toHaveLength(0);
});

// spec: UI-1728, UI-096
test("a peer system notification reopens its peer, not the local thread of the same id", async () => {
  const shown: Array<{ notice: Notice; click: () => void }> = [];
  const notifications: NotificationPort = {
    permission: () => "granted",
    requestPermission: async () => "granted",
    show: (notice, click) => shown.push({ notice, click }),
  };
  const peer = testHost();
  peer.client.connected();
  peer.client.index({ workspaces: [workspace("w1")], threads });
  peer.client.views("w1", {});
  peer.flush();
  let focused = 0;
  const { client, flush, host } = inWorkspace(
    {},
    {
      notifications,
      hasFocus: () => false,
      focusWindow: () => focused++,
      openPeer: () => ({ host: peer.host, close: () => {} }),
    },
  );
  client.answers.set("user.call", () => imported);
  client.index({
    workspaces: [workspace("w1")],
    threads,
    settings: { ...FLAVOR_SETTINGS, remoteIndexes: ["remote.index.example"] },
  });
  flush();
  fireEvent.click(await screen.findByText("Publish"));
  peer.client.indexEvents({ kind: "thread_upserted", thread: thread("t2", "review", "w1", { needsAttention: true }) });
  peer.flush();
  expect(shown).toHaveLength(1);
  expect(shown[0]?.notice.tag).toContain("remote.index.example");
  expect(shown[0]?.notice.threadId).toBeUndefined();
  const local = screen.getAllByTestId("thread-row").find((row) => row.textContent?.includes("checkout"));
  if (!local) throw new Error("Missing local thread");
  fireEvent.click(local);
  expect(screen.queryByTestId("remote-workspace")).toBeNull();
  act(() => shown[0]?.click());
  expect(focused).toBe(1);
  expect(screen.getByTestId("remote-workspace")).toBeDefined();
  expect(host.window.get(SELECTED_THREAD)).toBe("t1");
  expect(peer.host.window.get(SELECTED_THREAD)).toBe("t2");
});

// spec: UI-1727, UI-1728
test("a local row keeps its own menu and keys while a peer with matching ids is open", async () => {
  const peer = testHost();
  peer.client.connected();
  peer.client.index({ workspaces: [workspace("w1")], threads });
  peer.client.views("w1", {});
  peer.flush();
  const { client, flush, host } = inWorkspace({}, { openPeer: () => ({ host: peer.host, close: () => {} }) });
  client.answers.set("user.call", () => imported);
  client.index({
    workspaces: [workspace("w1")],
    threads,
    settings: { ...FLAVOR_SETTINGS, remoteIndexes: ["remote.index.example"] },
  });
  flush();
  fireEvent.click(await screen.findByText("Publish"));
  const panel = screen.getByTestId("peer-view");
  const sidebarKey = (key: string) => {
    fireEvent.keyDown(panel, { key: " ", code: "Space" });
    fireEvent.keyDown(panel, { key, code: `Key${key.toUpperCase()}` });
  };
  sidebarKey("b");
  expect(screen.queryAllByTestId("left-expand").length).toBeGreaterThan(0);
  sidebarKey("t");
  expect(screen.queryByTestId("left-expand")).toBeNull();
  const row = screen.getAllByTestId("thread-row")[0];
  if (!row) throw new Error("Missing local thread");
  fireEvent.contextMenu(row, { clientX: 5, clientY: 5 });
  await userEvent.setup().click(within(screen.getByTestId("context-menu")).getByText("Archive"));
  await waitFor(() => expect(client.callsTo("threads.archive")).toHaveLength(1));
  expect(peer.client.callsTo("threads.archive")).toHaveLength(0);
  expect(screen.getByTestId("remote-workspace")).toBeDefined();
  await act(async () => {
    row.focus();
    fireEvent.keyDown(row, { key: "j", code: "KeyJ", altKey: true });
  });
  expect(host.window.get(SELECTED_THREAD)).toBeDefined();
  expect(screen.queryByTestId("remote-workspace")).toBeNull();
});

// spec: UI-1728
test("a live native session stays interactive while the import index reloads", async () => {
  const navigated: string[] = [];
  const peer = testHost(undefined, {
    peerWindow: new WindowStore(),
    navigate: (url) => {
      navigated.push(url);
    },
  });
  peer.client.connected();
  peer.client.index({ workspaces: [workspace("w1")], threads });
  peer.client.views("w1", {});
  peer.flush();
  let poll!: () => void;
  const { client, flush } = inWorkspace(
    {},
    { openPeer: () => ({ host: peer.host, close: () => {} }) },
    {
      filePoll: (cb) => {
        poll = cb;
        return () => {};
      },
    },
  );
  client.answers.set("user.call", () => imported);
  client.index({
    workspaces: [workspace("w1")],
    threads,
    settings: { ...FLAVOR_SETTINGS, remoteIndexes: ["remote.index.example"] },
  });
  flush();
  fireEvent.click(await screen.findByText("Publish"));
  const panel = screen.getByTestId("remote-workspace");
  client.answers.set("user.call", () => ({ ...imported, online: false, threads: [] }));
  await act(async () => poll());
  expect(panel.hasAttribute("inert")).toBe(false);
  act(() => {
    peer.host.notices.notify({ title: "Peer", body: "View", url: "/app/w/v" });
    peer.host.commands.run("notice.open");
  });
  expect(navigated).toEqual([]);
  peer.client.model.setConnection({ kind: "reconnecting", attempt: 1, retryInMs: 1000, error: "lost" });
  peer.client.notify();
  peer.flush();
  expect(panel.hasAttribute("inert")).toBe(true);
  for (const key of [" ", "b"]) fireEvent.keyDown(document.body, { key });
  expect(screen.queryAllByTestId("left-expand").length).toBeGreaterThan(0);
  for (const key of [" ", "t"]) fireEvent.keyDown(document.body, { key });
  expect(screen.queryByTestId("left-expand")).toBeNull();
});

// spec: UI-1727
test("a remote workspace has a native host even for a colliding thread id", async () => {
  const events: string[] = [];
  const peer = testHost(undefined, { importer: async (url) => ({ default: () => () => events.push(url) }) });
  peer.client.connected();
  peer.client.index({ workspaces: [workspace("w1")], threads });
  peer.client.views("w1", {});
  peer.flush();
  let closed = 0;
  const { client, flush, host } = inWorkspace(
    {},
    {
      openPeer: () => ({
        host: peer.host,
        close: () => {
          closed++;
          events.push("close");
        },
      }),
    },
  );
  client.answers.set("user.call", () => imported);
  client.index({
    workspaces: [workspace("w1")],
    threads: threads.slice(0, 1),
    settings: { ...FLAVOR_SETTINGS, remoteIndexes: ["remote.index.example"] },
  });
  flush();
  const remote = await screen.findByText("Publish");
  expect(remote.closest(".omfp-wsection")?.textContent).toContain("docs");
  expect(remote.closest(".omfp-wsection")?.textContent).toContain("build");
  fireEvent.click(remote);
  const panel = screen.getByTestId("remote-workspace");
  expect(panel.tagName).not.toBe("IFRAME");
  expect(peer.host.commands.resolve("view.app")).toBeUndefined();
  expect(peer.host.window.get(SELECTED_THREAD)).toBe("t1");
  expect(host.window.get(SELECTED_THREAD)).toBe("t1");
  const section = remote.closest(".omfp-wsection");
  if (!section) throw new Error("Missing remote workspace section");
  await userEvent.setup().click(within(section as HTMLElement).getByText("+ thread"));
  expect(peer.host.window.get(DRAFT_THREAD)?.workspaceId).toBe("w1");
  expect(peer.host.window.get(SELECTED_THREAD)).toBeUndefined();
  expect(closed).toBe(0);
  await act(async () => {
    await peer.host.init.load("user", "/user");
    await peer.host.init.load("workspace", "/workspace", "w1");
  });
  fireEvent.click(screen.getByTestId("thread-row"));
  expect(events).toEqual(["/workspace", "/user", "close"]);
  for (const id of ["view.app", "view.appFull", "view.appStandalone"])
    expect(peer.host.commands.resolve(id)).toBeUndefined();
  expect(screen.queryByTestId("remote-workspace")).toBeNull();
});

const imported = {
  machine: "build",
  origin: "https://build.test",
  name: "docs",
  workspaceId: "w1",
  online: true,
  threads: [{ id: "t1", title: "Publish", settled: true, needsAttention: false, updatedAt: 10 }],
};

// spec: UI-1731, UI-624
test("an offline imported header moves among local workspaces with keys without targeting its colliding id", async () => {
  const { client, flush, host } = inWorkspace();
  const method = "remote.index.example";
  client.answers.set("user.call", () => ({ ...imported, online: false }));
  client.answers.set("workspaces.reorder", () => ({}));
  const settings = { ...FLAVOR_SETTINGS, remoteIndexes: [method], remotePositions: { [method]: 1 } };
  client.index({ workspaces: [workspace("w1"), workspace("w2")], threads, settings });
  flush();
  await screen.findByText("Publish");
  const order = () => screen.getAllByTestId("workspace-section").map((el) => el.dataset.workspaceId);
  expect(order()).toEqual(["w1", method, "w2"]);
  const header = screen.getAllByTestId("workspace-collapse")[1];
  if (!header) throw new Error("Missing header");
  await act(async () => {
    header.focus();
    host.commands.run("threads.moveUp", [], ["threads"]);
  });
  expect(client.callsTo("workspaces.reorder")[0]?.params).toEqual({ workspaceId: method, beforeId: "w1" });
  client.indexEvents({ kind: "settings_changed", settings: { ...settings, remotePositions: { [method]: 0 } } });
  flush();
  expect(order()).toEqual([method, "w1", "w2"]);
  expect(document.activeElement === header).toBe(true);
  expect(client.callsTo("threads.reorder")).toHaveLength(0);
});

// spec: UI-022, UI-1727
test("the no-match hint counts only imports matching the sidebar search", async () => {
  const { client, flush } = inWorkspace();
  client.answers.set("user.call", () => imported);
  client.index({
    workspaces: [workspace("w1")],
    threads,
    settings: { ...FLAVOR_SETTINGS, remoteIndexes: ["remote.index.example"] },
  });
  flush();
  await screen.findByText("Publish");
  const user = userEvent.setup();
  const field = screen.getByTestId("thread-filter");
  await user.type(field, "PUBL");
  expect(screen.queryByTestId("no-threads")).toBeNull();
  expect(screen.getByText("Publish").textContent).toBe("Publish");
  await user.type(field, "x");
  expect(screen.queryByText("Publish")).toBeNull();
  expect(screen.queryByTestId("no-threads") !== null).toBe(true);
});

function ImportsProbe({ rendered }: { rendered: () => void }) {
  const { imports } = useRemoteWorkspaces(true);
  rendered();
  return <p>{imports[0]?.name}</p>;
}

// spec: UI-1726, UI-1727
test("unchanged peer snapshots do not re-render the frame or restart polling with new settings", async () => {
  let poll!: () => void;
  let renders = 0;
  const base = testHost(undefined, {
    filePoll: (check) => {
      poll = check;
      return () => {};
    },
  });
  const { client, flush } = renderWithHost(<ImportsProbe rendered={() => renders++} />, base);
  client.answers.set("user.call", () => structuredClone(imported));
  client.connected();
  const refresh = () => {
    client.index({ settings: { ...FLAVOR_SETTINGS, remoteIndexes: ["remote.index.example"] } });
    flush();
  };
  refresh();
  await screen.findByText("docs");
  const before = renders;
  await act(async () => poll());
  expect(renders).toBe(before);
  refresh();
  expect(client.callsTo("user.call")).toHaveLength(2);
});

// spec: UI-1726, UI-1727
test("a local reconnect keeps the cached panel inert until the peer answers again", async () => {
  const { client, flush } = inWorkspace();
  client.answers.set("user.call", () => imported);
  client.index({
    workspaces: [workspace("w1")],
    threads,
    settings: { ...FLAVOR_SETTINGS, remoteIndexes: ["remote.index.example"] },
  });
  flush();
  fireEvent.click(await screen.findByText("Publish"));
  const panel = screen.getByTestId("remote-workspace");
  expect(panel.hasAttribute("inert")).toBe(false);
  client.model.setConnection({ kind: "reconnecting", attempt: 1, retryInMs: 1000, error: "closed" });
  client.notify();
  flush();
  expect(panel.hasAttribute("inert")).toBe(true);
  const fresh = Promise.withResolvers<typeof imported>();
  client.answers.set("user.call", () => fresh.promise);
  client.connected();
  flush();
  expect(screen.getByTestId("remote-workspace") === panel).toBe(true);
  expect(panel.hasAttribute("inert")).toBe(true);
  await act(async () => fresh.resolve(imported));
  expect(panel.hasAttribute("inert")).toBe(false);
});

// spec: UI-1726, UI-1727
test("a reconnecting import keeps its frame and list until removed or definitively refused", async () => {
  let poll!: () => void;
  const { client, flush } = inWorkspace(
    {},
    {},
    {
      filePoll: (check) => {
        poll = check;
        return () => {};
      },
    },
  );
  const refresh = (remoteIndexes: string[]) => {
    client.index({ workspaces: [workspace("w1")], threads, settings: { ...FLAVOR_SETTINGS, remoteIndexes } });
    flush();
  };
  const method = "remote.index.example";
  client.answers.set("user.call", () => imported);
  refresh([method]);
  fireEvent.click(await screen.findByText("Publish"));
  const panel = screen.getByTestId("remote-workspace");
  refresh([method]);
  expect(panel.hasAttribute("inert")).toBe(false);
  const offline = { machine: "build", origin: imported.origin, name: "docs", online: false, threads: [] };
  client.answers.set("user.call", () => offline);
  await act(async () => poll());
  expect(screen.queryByTestId("remote-workspace") === panel).toBe(true);
  expect(panel.hasAttribute("inert")).toBe(true);
  expect(screen.getByText("Publish").textContent).toBe("Publish");
  client.answers.set("user.call", () => imported);
  await act(async () => poll());
  expect(screen.queryByTestId("remote-workspace") === panel).toBe(true);
  expect(panel.hasAttribute("inert")).toBe(false);
  client.answers.set("user.call", () => ({ ...offline, reason: "unauthorized" }));
  await act(async () => poll());
  expect(screen.queryByTestId("remote-workspace") === null).toBe(true);
  expect(screen.getByText(/token rejected/i).textContent).toContain("build");
  client.answers.set("user.call", () => imported);
  await act(async () => poll());
  fireEvent.click(screen.getByText("Publish"));
  refresh([]);
  expect(screen.queryByTestId("remote-workspace") === null).toBe(true);
  refresh([method]);
  fireEvent.click(await screen.findByText("Publish"));
  client.answers.set("user.call", () => ({ ...imported, origin: "https://different.test" }));
  await act(async () => poll());
  expect(screen.queryByTestId("remote-workspace") === null).toBe(true);
});

function shownView(): string | undefined {
  return screen.getByTestId("view").dataset.view;
}

const MANIFEST = {
  default: "work",
  views: {
    lean: { title: "Lean", layout: "omfp:header" },
    review: { title: "Review", layout: ["col", {}, "omfp:transcript", "omfp:chat"] },
    work: { title: "Work", layout: ["row", {}, "omfp:chat", "omfp:workspace"] },
  },
};

describe("frame", () => {
  // spec: UI-274
  test("a reveal request selects the tab holding the widget, else floats it in a panel of this window", async () => {
    const tabs = {
      views: { work: { layout: ["row", {}, "omfp:chat", ["tabs", {}, "omfp:workspace", "omfp:background"]] } },
    };
    const withBackground = { registry: new Map([...registry, ["omfp:background", stub("background")]]) };
    const test = inWorkspace({ manifest: tabs }, withBackground);
    // The tab not selected keeps its widget mounted, hidden (UI-400).
    const hidden = () => screen.getByTestId("stub-background").closest("[hidden]") !== null;
    expect(hidden()).toBe(true);
    act(() => test.host.window.set(REVEAL_WIDGET, { reference: "omfp:background", nonce: 1 }));
    test.flush();
    await waitFor(() => expect(hidden()).toBe(false));
    expect(screen.queryByTestId("floating-widget")).toBeNull();
    // The view showed it: the request is done.
    expect(test.host.window.get(REVEAL_WIDGET)).toBeUndefined();
    cleanup();

    const without = inWorkspace(
      { manifest: { views: { work: { layout: ["row", {}, "omfp:chat", "omfp:workspace"] } } } },
      withBackground,
    );
    act(() => without.host.window.set(REVEAL_WIDGET, { reference: "omfp:background", nonce: 2 }));
    without.flush();
    const panel = screen.getByTestId("floating-widget");
    expect(within(panel).getByTestId("floating-widget-title").textContent).toBe("Background");
    expect(within(panel).queryByTestId("stub-background")).not.toBeNull();
    await without.user.click(within(panel).getByTestId("floating-widget-close"));
    expect(screen.queryByTestId("floating-widget")).toBeNull();
    expect(without.client.callsTo("views.unmount")).toEqual([]);
  });

  // spec: UI-452
  test("a side tab bar is the main slot's one-row bar and scrolls its selected tab into view", async () => {
    const tabs = {
      views: { work: { layout: ["row", {}, "omfp:chat", ["tabs", {}, "omfp:workspace", "omfp:background"]] } },
    };
    const withBackground = { registry: new Map([...registry, ["omfp:background", stub("background")]]) };
    const scrolled: Array<string | null> = [];
    const scroll = spyOn(Element.prototype, "scrollIntoView").mockImplementation(function (this: Element, options) {
      expect(options).toEqual({ block: "nearest", inline: "nearest" });
      scrolled.push(this.textContent);
    });
    try {
      const test = inWorkspace({ manifest: tabs }, withBackground);
      const bar = document.querySelector('.omfp-view__tabs:not([data-slot]) > .omfp-view__tabbar > [role="tablist"]');
      expect(bar?.querySelectorAll('[role="tab"]').length).toBe(2);
      act(() => test.host.window.set(REVEAL_WIDGET, { reference: "omfp:background", nonce: 1 }));
      test.flush();
      await waitFor(() => expect(scrolled.at(-1)).toBe("Background"));
    } finally {
      scroll.mockRestore();
    }
  });

  // spec: UI-452
  test("a tab list too wide for its bar scrolls sideways under the wheel and marks the edges with more tabs", () => {
    const tabs = {
      views: { work: { layout: ["row", {}, "omfp:chat", ["tabs", {}, "omfp:workspace", "omfp:background"]] } },
    };
    inWorkspace({ manifest: tabs }, { registry: new Map([...registry, ["omfp:background", stub("background")]]) });
    const list = document.querySelector<HTMLElement>('.omfp-view__tabs:not([data-slot]) [role="tablist"]');
    if (list === null) {
      throw new Error("no tab list");
    }
    // happy-dom lays nothing out: a list 100 px wide over 300 px of tabs.
    Object.defineProperty(list, "clientWidth", { value: 100 });
    Object.defineProperty(list, "scrollWidth", { value: 300 });
    const edges = () => [list.hasAttribute("data-more-start"), list.hasAttribute("data-more-end")];
    markTabEdges(list);
    expect(edges()).toEqual([false, true]);
    const wheel = new WheelEvent("wheel", { deltaY: 120, cancelable: true });
    act(() => {
      list.dispatchEvent(wheel);
    });
    expect([list.scrollLeft, wheel.defaultPrevented]).toEqual([120, true]);
    // Ctrl with the wheel is the page's zoom, not the list's (happy-dom's WheelEvent takes no modifier keys).
    const zoom = new WheelEvent("wheel", { deltaY: 120, cancelable: true });
    Object.defineProperty(zoom, "ctrlKey", { value: true });
    act(() => {
      list.dispatchEvent(zoom);
    });
    expect([list.scrollLeft, zoom.defaultPrevented]).toEqual([120, false]);
    markTabEdges(list);
    expect(edges()).toEqual([true, true]);
    list.scrollLeft = 200;
    markTabEdges(list);
    expect(edges()).toEqual([true, false]);
  });

  // spec: UI-024, UI-100, UI-303, UI-301
  test("the left column is the frame's; the default view renders its widgets; even one view has its tab", () => {
    const { client, flush, host } = setup();
    const left = screen.getByTestId("left-column");
    expect(within(left).getByTestId("sidebar")).toBeDefined();
    expect(left.contains(screen.getByTestId("view"))).toBe(false);
    expect(screen.getByTestId("view").dataset.view).toBe("default");
    // Before a workspace's views arrive, the user's default view (the flavor's, with the canvas on the side) stands in.
    expect(shownWidgets()).toEqual(["omfp:header", "omfp:chat", "omfp:canvas"]);
    act(() => host.window.set(SELECTED_THREAD, "t1"));
    client.views("w1");
    flush();
    expect(shownWidgets()).toEqual(["omfp:header", "omfp:chat", "omfp:canvas"]);
    expect(screen.getAllByTestId("mode-view").map((tab) => [tab.textContent, tab.dataset.current])).toEqual([
      ["Default", "true"],
    ]);
    expect(screen.queryByTestId("layout-edit")).toBeNull();
    expect(screen.queryByTestId("view-switcher")).toBeNull();
    expect(screen.queryByTestId("safety-net")).toBeNull();
  });

  // spec: UI-003
  test("the banner shows while connecting and goes away once connected, without blocking the view", () => {
    const { client, flush } = setup({}, false);
    expect(screen.getByTestId("connection-banner").dataset.tone).toBe("info");
    expect(screen.getByTestId("view")).toBeDefined();
    client.connected();
    flush();
    expect(screen.queryByTestId("connection-banner")).toBeNull();
    act(() => client.model.setConnection({ kind: "reconnecting", attempt: 2, retryInMs: 1500, error: "closed" }));
    client.notify();
    flush();
    expect(screen.getByTestId("connection-banner").textContent).toBe(
      "Connection lost. Reconnecting in 2 s (attempt 2)…",
    );
  });

  // spec: UI-023, UI-095
  test("a `:` line opened before the index arrives keeps the focus when the column then shows no workspace", () => {
    const { client, flush } = setup({}, false);
    client.connected();
    flush();
    press(":");
    expect(document.activeElement?.getAttribute("data-testid")).toBe("command-line-input");
    client.index({ workspaces: [], threads: [] });
    flush();
    expect(screen.getByTestId("add-workspace")).toBeDefined();
    expect(document.activeElement?.getAttribute("data-testid")).toBe("command-line-input");
  });

  // spec: UI-095, UI-091, UI-094, UI-097
  test("`:` opens the command line; `:theme dark` is window-local, `:density normal` goes to the daemon", async () => {
    const { client, flush, user } = setup();
    expect(document.documentElement.dataset.colorScheme).toBe("system");
    expect(document.documentElement.dataset.density).toBe("compact");
    press(":");
    const input = screen.getByTestId("command-line-input");
    expect(document.activeElement === input).toBe(true);
    await user.type(input, "the");
    expect(screen.getAllByTestId("command-option").map((option) => option.dataset.value)).toEqual(["theme"]);
    await user.keyboard("{Tab}");
    expect((input as HTMLInputElement).value).toBe("theme ");
    expect(screen.getAllByTestId("command-option").map((option) => option.dataset.value)).toEqual([
      "theme system",
      "theme light",
      "theme dark",
      "theme synth",
      "theme catppuccin",
      "theme gruvbox",
      "theme tokyo-night",
      "theme nord",
      "theme solarized",
      "theme rose-pine",
      "theme graphite",
      "theme paper",
      "theme clay",
      "theme primer",
      "theme accent",
      "theme matugen",
    ]);
    await user.type(input, "d{Enter}");
    expect(screen.queryByTestId("command-line")).toBeNull();
    expect(document.documentElement.dataset.colorScheme).toBe("dark");
    press(":");
    await user.type(screen.getByTestId("command-line-input"), "density normal{Enter}");
    expect(client.callsTo("settings.set").map((call) => call.params)).toEqual([{ ui: { density: "normal" } }]);
    expect(document.documentElement.dataset.density).toBe("compact");
    client.indexEvents({ kind: "settings_changed", settings: { ui: { density: "normal" }, keymap: [], error: null } });
    flush();
    expect(document.documentElement.dataset.density).toBe("normal");
  });

  // spec: UI-1002
  test("the `:` line previews the highlighted theme, undone when the highlight moves or the line closes, kept when run", async () => {
    const { user } = setup();
    const root = document.documentElement;
    const shown = () => [root.dataset.theme, root.dataset.colorScheme];
    expect(shown()).toEqual(["synth", "system"]);
    press(":");
    const input = screen.getByTestId("command-line-input");
    await user.type(input, "theme ");
    await user.keyboard("{ArrowDown}{ArrowDown}");
    expect(shown()).toEqual(["synth", "light"]);
    await user.keyboard("{ArrowDown}{ArrowDown}{ArrowDown}");
    expect(shown()).toEqual(["catppuccin", "system"]);
    // Typing moves the highlight away: nothing previews.
    await user.type(input, "g");
    expect(shown()).toEqual(["synth", "system"]);
    await user.keyboard("{ArrowDown}");
    expect(shown()).toEqual(["gruvbox", "system"]);
    await user.keyboard("{Escape}");
    expect(shown()).toEqual(["synth", "system"]);
    press(":");
    await user.type(screen.getByTestId("command-line-input"), "theme ");
    await user.keyboard("{ArrowDown}{ArrowDown}{ArrowDown}{Enter}");
    expect(screen.queryByTestId("command-line")).toBeNull();
    expect(shown()).toEqual(["synth", "dark"]);
    // Running another option than the previewed one undoes the preview first.
    press(":");
    await user.type(screen.getByTestId("command-line-input"), "theme ");
    await user.keyboard("{ArrowDown}{ArrowDown}");
    expect(shown()).toEqual(["synth", "light"]);
    const gruvbox = screen.getAllByTestId("command-option").find((option) => option.dataset.value === "theme gruvbox");
    if (gruvbox === undefined) {
      throw new Error("no gruvbox option");
    }
    await user.click(gruvbox);
    expect(shown()).toEqual(["synth", "dark"]);
  });

  // spec: UI-513, UI-510, UI-511
  test("`:theme <theme> <scheme>` sets the daemon's theme and the window's scheme; `<html>` follows the setting", async () => {
    const { client, flush, host, user } = setup();
    expect(document.documentElement.dataset.theme).toBe("synth");
    press(":");
    const input = screen.getByTestId("command-line-input");
    await user.type(input, "theme gruvbox ");
    expect(screen.getAllByTestId("command-option").map((option) => option.dataset.value)).toEqual([
      "theme gruvbox system",
      "theme gruvbox light",
      "theme gruvbox dark",
    ]);
    await user.type(input, "dark{Enter}");
    expect(client.callsTo("settings.set").map((call) => call.params)).toEqual([{ ui: { theme: "gruvbox" } }]);
    expect(document.documentElement.dataset.colorScheme).toBe("dark");
    expect(document.documentElement.dataset.theme).toBe("synth");
    client.indexEvents({ kind: "settings_changed", settings: { ui: { theme: "gruvbox" }, keymap: [], error: null } });
    flush();
    expect(document.documentElement.dataset.theme).toBe("gruvbox");
    press(":");
    await user.type(screen.getByTestId("command-line-input"), "theme dracula{Enter}");
    expect(host.window.get(ERRORS).map(({ text }) => text)).toEqual(["Unknown colour scheme or theme: dracula"]);
    expect(client.callsTo("settings.set").length).toBe(1);
  });

  // spec: UI-513, UI-510
  test("`:theme matugen` selects the user theme, Synth without one", async () => {
    const { client, flush, user } = setup();
    client.indexEvents({ kind: "settings_changed", settings: { ui: { theme: "nord" }, keymap: [], error: null } });
    flush();
    expect(document.documentElement.dataset.theme).toBe("nord");
    press(":");
    await user.type(screen.getByTestId("command-line-input"), "theme matugen{Enter}");
    expect(client.callsTo("settings.set").map((call) => call.params)).toEqual([{ ui: { theme: "matugen" } }]);
    client.indexEvents({ kind: "settings_changed", settings: { ui: { theme: "matugen" }, keymap: [], error: null } });
    flush();
    expect(document.documentElement.dataset.theme).toBe("synth");
    expect(document.head.querySelector("style[data-omfp-theme]")?.textContent).toBe("");
  });

  // spec: UI-794, UI-097
  test("`:set skin=boring` goes to the daemon; `<html data-skin>` follows the setting, whatever the theme", async () => {
    const { client, flush, user } = setup();
    expect(document.documentElement.dataset.skin).toBe("crush");
    press(":");
    await user.type(screen.getByTestId("command-line-input"), "set skin=boring{Enter}");
    expect(client.callsTo("settings.set").map((call) => call.params)).toEqual([{ ui: { skin: "boring" } }]);
    expect(document.documentElement.dataset.skin).toBe("crush");
    client.indexEvents({
      kind: "settings_changed",
      settings: { ui: { skin: "boring", theme: "nord" }, keymap: [], error: null },
    });
    flush();
    expect([document.documentElement.dataset.skin, document.documentElement.dataset.theme]).toEqual(["boring", "nord"]);
    // Unset, the flavor's skin is back; without the flavor, the core's.
    client.indexEvents({ kind: "settings_changed", settings: FLAVOR_SETTINGS });
    flush();
    expect(document.documentElement.dataset.skin).toBe("crush");
    client.indexEvents({ kind: "settings_changed", settings: { ui: {}, keymap: [], error: null } });
    flush();
    expect([document.documentElement.dataset.skin, document.documentElement.dataset.theme]).toEqual([
      "boring",
      "graphite",
    ]);
  });

  // spec: UI-091, UI-510, UI-794
  test("`<html>` keeps the appearance the page loaded with until the first `index` snapshot gives the settings", () => {
    const root = document.documentElement;
    Object.assign(root.dataset, { theme: "graphite", skin: "boring", density: "normal", motion: "reduced" });
    root.style.fontSize = "20px";
    const { client, flush } = setup({}, false);
    client.connected();
    flush();
    const appearance = () => [
      root.dataset.colorScheme,
      root.dataset.theme,
      root.dataset.skin,
      root.dataset.density,
      root.dataset.motion,
      root.style.fontSize,
    ];
    expect(appearance()).toEqual(["system", "graphite", "boring", "normal", "reduced", "20px"]);
    client.index({ settings: { ...FLAVOR_SETTINGS, ui: { ...FLAVOR_SETTINGS.ui, theme: "nord" } } });
    flush();
    expect(appearance()).toEqual(["system", "nord", "crush", "compact", "full", "17px"]);
  });

  // spec: UI-526
  test("the `:` line runs `window.theme` by its id and its alias", async () => {
    const { user } = setup();
    const schemes: Array<string | undefined> = [];
    for (const line of ["window.theme dark", "theme light"]) {
      press(":");
      await user.type(screen.getByTestId("command-line-input"), `${line}{Enter}`);
      schemes.push(document.documentElement.dataset.colorScheme);
    }
    expect(schemes).toEqual(["dark", "light"]);
  });

  // spec: UI-336
  test("the arrows scroll the highlighted option of the `:` menu into view", async () => {
    const { user } = setup();
    const scrolled: Array<string | null> = [];
    const scroll = spyOn(Element.prototype, "scrollIntoView").mockImplementation(function (this: Element, options) {
      expect(options).toEqual({ block: "nearest" });
      scrolled.push(this.getAttribute("data-value"));
    });
    try {
      press(":");
      await user.type(screen.getByTestId("command-line-input"), "theme ");
      expect(scrolled).toEqual([]);
      await user.keyboard("{ArrowDown}{ArrowDown}{ArrowUp}{ArrowUp}");
      expect(scrolled).toEqual(["theme system", "theme light", "theme system", "theme matugen"]);
    } finally {
      scroll.mockRestore();
    }
  });

  // spec: UI-095, UI-026, UI-1023
  test("`:archive` runs on the selected thread and Escape closes the line, giving the focus back", async () => {
    const { client, host, user } = setup();
    act(() => host.window.set(SELECTED_THREAD, "t1"));
    const row = screen.getAllByTestId("thread-row")[0];
    row?.focus();
    press(":");
    await user.keyboard("{Escape}");
    expect(screen.queryByTestId("command-line")).toBeNull();
    expect(document.activeElement === row).toBe(true);
    press(":");
    await user.type(screen.getByTestId("command-line-input"), "arch");
    await user.click(screen.getAllByTestId("command-option")[0] ?? document.body);
    expect(client.callsTo("threads.archive").map((call) => call.params)).toEqual([{ threadId: "t1" }]);
    // The window shows the next thread of the archived one's workspace (UI-1023).
    expect(host.window.get(SELECTED_THREAD)).toBe("t2");
    press(":");
    await user.type(screen.getByTestId("command-line-input"), "nope{Enter}");
    expect(screen.getByTestId("command-line-error").textContent).toBe("Unknown command: nope");
  });

  // spec: UI-095, UI-407
  test("the `:` line neither lists nor runs a command of a scope it is not in, and says which scope runs it", async () => {
    const { host, user } = setup();
    const ran: string[] = [];
    act(() => {
      host.commands.register({
        id: "draft.only",
        title: "Only in the composer",
        aliases: ["draftonly"],
        scope: "composer",
        run: () => {
          ran.push("draft.only");
        },
      });
    });
    document.body.focus();
    press(":");
    await user.type(screen.getByTestId("command-line-input"), "draftonl");
    expect(screen.queryAllByTestId("command-option").length).toBe(0);
    await user.type(screen.getByTestId("command-line-input"), "y{Enter}");
    expect(screen.getByTestId("command-line-error").textContent).toBe(
      "draftonly runs only with the focus in the composer scope",
    );
    expect(ran.length).toBe(0);
  });

  // spec: UI-095, UI-023, UI-021, UI-321
  test("vim keys move through threads, `Space a` reaches the waiting thread, `Space n` opens a draft, `Space w` the + workspace field", () => {
    const { client, flush, host, tick } = setup();
    document.body.focus();
    press("j");
    expect(host.window.get(SELECTED_THREAD)).toBe("t1");
    press("j");
    expect(host.window.get(SELECTED_THREAD)).toBe("t2");
    press("g");
    press("g");
    expect(host.window.get(SELECTED_THREAD)).toBe("t1");
    press("G", { shiftKey: true });
    expect(host.window.get(SELECTED_THREAD)).toBe("t2");
    client.indexEvents({ kind: "thread_upserted", thread: thread("t1", "checkout", "w1", { needsAttention: true }) });
    flush();
    // A sequence whose next key comes too late is dropped (the leader menu, shown at once, waits instead: UI-321).
    press("g");
    tick(5000);
    press("g");
    expect(host.window.get(SELECTED_THREAD)).toBe("t2");
    press("Escape");
    press(" ");
    press("a");
    expect(host.window.get(SELECTED_THREAD)).toBe("t1");
    press(" ");
    press("n");
    expect(host.window.get(DRAFT_THREAD)).toEqual({ workspaceId: "w1" });
    expect(host.window.get(SELECTED_THREAD)).toBeUndefined();
    expect(screen.getByTestId("draft-thread")).toBeDefined();
    press(" ");
    press("w");
    expect(document.activeElement === screen.getByTestId("new-workspace-input")).toBe(true);
  });

  // spec: UI-023
  test("`:new` without a current workspace focuses the + workspace field", async () => {
    const { host, user } = setup();
    press(":");
    await user.type(screen.getByTestId("command-line-input"), "new{Enter}");
    expect(host.window.get(DRAFT_THREAD)).toBeUndefined();
    expect(document.activeElement === screen.getByTestId("new-workspace-input")).toBe(true);
  });

  // spec: UI-095, UI-025
  test("`:rescan` completes like other commands and rescans the current workspace", async () => {
    const { client, host, user } = setup();
    client.answers.set("workspaces.rescan", () => workspace("w1"));
    press(":");
    await user.type(screen.getByTestId("command-line-input"), "resc");
    // Without a current workspace there is nothing to rescan.
    expect(screen.queryAllByTestId("command-option").map((option) => option.dataset.value)).toEqual([]);
    await user.keyboard("{Escape}");
    act(() => host.window.set(SELECTED_THREAD, "t1"));
    press(":");
    await user.type(screen.getByTestId("command-line-input"), "resc");
    expect(screen.getAllByTestId("command-option").map((option) => option.dataset.value)).toEqual(["rescan"]);
    await user.click(screen.getAllByTestId("command-option")[0] ?? document.body);
    expect(client.callsTo("workspaces.rescan").map((call) => call.params)).toEqual([{ workspaceId: "w1" }]);
  });

  // spec: UI-904
  test("`:reload-init` evaluates the current workspace's init files again, `:reload-init all` every workspace's", async () => {
    const { client, host, user } = setup();
    client.answers.set("workspaces.reload_init", () => ({ workspaces: [] }));
    act(() => host.window.set(SELECTED_THREAD, "t1"));
    press(":");
    await user.type(screen.getByTestId("command-line-input"), "reload-init{Enter}");
    press(":");
    await user.type(screen.getByTestId("command-line-input"), "reload-init all{Enter}");
    expect(client.callsTo("workspaces.reload_init").map((call) => call.params)).toEqual([{ workspaceId: "w1" }, {}]);
  });

  // spec: UI-026, UI-1023
  test("`:delete` immediately deletes the thread and shows the previous one of its workspace, the last one", async () => {
    const { client, host, user } = setup();
    act(() => host.window.set(SELECTED_THREAD, "t2"));
    press(":");
    await user.type(screen.getByTestId("command-line-input"), "delete{Enter}");
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(client.callsTo("threads.delete").map((call) => call.params)).toEqual([{ threadId: "t2" }]);
    expect(host.window.get(SELECTED_THREAD)).toBe("t1");
  });

  // spec: UI-091, UI-510, DMN-240
  test("the daemon's theme replaces the bundle's link once the index is live, and follows theme_changed", () => {
    const link = document.createElement("link");
    link.setAttribute("data-omfp-theme", "");
    document.head.append(link);
    const { client, flush } = setup({}, false);
    expect(document.head.querySelector("link[data-omfp-theme]") === link).toBe(true);
    client.connected();
    const settings = (theme: BuiltinTheme): Settings => ({ ui: { theme }, keymap: [], error: null });
    client.index({ theme: { css: ":root { --omfp-primary: red; }" }, settings: settings("matugen") });
    flush();
    expect(document.head.querySelector("link[data-omfp-theme]")).toBeNull();
    expect(document.head.querySelector("style[data-omfp-theme]")?.textContent).toBe(":root { --omfp-primary: red; }");
    client.indexEvents({ kind: "theme_changed", theme: { css: null } });
    flush();
    expect(document.head.querySelector("style[data-omfp-theme]")?.textContent).toBe("");
  });

  // spec: UI-091, UI-510, DMN-240
  test("the user theme shows only while the theme is `matugen`, and follows theme_changed under any theme", () => {
    const link = document.createElement("link");
    link.setAttribute("data-omfp-theme", "");
    document.head.append(link);
    const { client, flush } = setup({}, false);
    client.connected();
    const settings = (theme: BuiltinTheme): Settings => ({ ui: { theme }, keymap: [], error: null });
    const shown = () => document.head.querySelector("style[data-omfp-theme]")?.textContent;
    const red = ":root { --omfp-primary: red; }";
    const blue = ":root { --omfp-primary: blue; }";
    client.index({ theme: { css: red }, settings: settings("nord") });
    flush();
    expect([document.head.querySelector("link[data-omfp-theme]"), shown()]).toEqual([null, ""]);
    client.indexEvents({ kind: "settings_changed", settings: settings("matugen") });
    flush();
    expect([document.documentElement.dataset.theme, shown()]).toEqual(["synth", red]);
    client.indexEvents({ kind: "settings_changed", settings: settings("gruvbox") });
    flush();
    expect([document.documentElement.dataset.theme, shown()]).toEqual(["gruvbox", ""]);
    client.indexEvents({ kind: "theme_changed", theme: { css: blue } });
    flush();
    expect(shown()).toBe("");
    client.indexEvents({ kind: "settings_changed", settings: settings("matugen") });
    flush();
    expect(shown()).toBe(blue);
    client.indexEvents({ kind: "theme_changed", theme: { css: red } });
    flush();
    expect(shown()).toBe(red);
  });

  // spec: UI-092
  test("the live region announces the selected thread's state and the threads awaiting input", () => {
    const { client, flush, host } = setup();
    act(() => host.window.set(SELECTED_THREAD, "t1"));
    expect(screen.getByTestId("live-region").textContent).toBe("checkout: idle");
    expect(screen.getByTestId("live-region").getAttribute("aria-live")).toBe("polite");
    client.indexEvents({ kind: "thread_upserted", thread: thread("t2", "flaky", "w1", { needsAttention: true }) });
    flush();
    expect(screen.getByTestId("live-region").textContent).toBe("checkout: idle. 1 thread awaits input");
  });

  // spec: UI-098, UI-167, UI-095
  test("the mode line follows the focus; only key-caused mode changes are announced", async () => {
    const { user } = setup({ registry: new Map([...registry, ["omfp:chat", StubComposer]]) });
    // The mode pill is rendered again on each mode change (its entrance motion).
    const line = () => screen.getByTestId("mode-line");
    const live = screen.getByTestId("live-region");
    expect([line().textContent, screen.getByTestId("app").dataset.mode]).toEqual(["THREADS", "threads"]);
    expect(line().dataset.mode).toBe("threads");
    press("i");
    expect([line().textContent, screen.getByTestId("app").dataset.mode]).toEqual(["INSERT", "insert"]);
    expect(line().dataset.mode).toBe("insert");
    expect(live.textContent).toBe("INSERT mode");
    // Esc: Insert → View, the composer's field being in the view; Esc again: View → Threads.
    press("Escape");
    expect([line().textContent, line().dataset.mode]).toEqual(["VIEW", "view"]);
    expect(live.textContent).toBe("VIEW mode");
    press("Escape");
    expect([line().textContent, line().dataset.mode]).toEqual(["THREADS", "threads"]);
    expect(live.textContent).toBe("THREADS mode");
    // `v` enters the view again.
    press("v");
    expect(line().textContent).toBe("VIEW");
    press(":");
    expect([line().textContent, line().dataset.mode]).toEqual(["COMMAND", "command"]);
    // The `:` line takes the place of the mode line's segments (UI-168).
    expect(screen.getByTestId("mode-bar").contains(screen.getByTestId("command-line"))).toBe(true);
    press("Escape");
    await user.click(screen.getByTestId("stub-input"));
    expect(line().textContent).toBe("INSERT");
    expect(live.textContent).not.toBe("INSERT mode");
  });

  // spec: UI-096
  test("notifications only without focus; permission on a gesture; a click focuses the window on the thread", () => {
    const shown: Array<{ notification: Notice; click: () => void }> = [];
    let permission: NotificationPermission = "default";
    let requested = 0;
    let focused = true;
    let windowFocused = 0;
    const port: NotificationPort = {
      permission: () => permission,
      requestPermission: async () => {
        requested += 1;
        permission = "granted";
        return permission;
      },
      show: (notification, click) => shown.push({ notification, click }),
    };
    const { client, flush, host } = setup({
      notifications: port,
      hasFocus: () => focused,
      focusWindow: () => {
        windowFocused += 1;
      },
    });
    fireEvent.pointerDown(document.body);
    fireEvent.keyDown(document.body, { key: "x" });
    expect(requested).toBe(1);
    client.indexEvents({ kind: "thread_upserted", thread: thread("t1", "checkout", "w1", { needsAttention: true }) });
    flush();
    expect(shown).toEqual([]);
    focused = false;
    client.indexEvents(
      { kind: "thread_upserted", thread: thread("t2", "flaky", "w1", { process: { state: "failed", message: "x" } }) },
      { kind: "thread_upserted", thread: thread("t1", "checkout", "w1", { settled: false }) },
    );
    flush();
    client.indexEvents({ kind: "thread_upserted", thread: thread("t1", "checkout", "w1") });
    flush();
    expect(shown.map(({ notification }) => [notification.threadId, notification.tone, notification.title])).toEqual([
      ["t2", "failed", "flaky"],
      ["t1", "finished", "checkout"],
    ]);
    // Shown as system notifications, so not in the mode line too (UI-192).
    expect(host.window.get(NOTICES).map((notice) => notice.threadId)).toEqual(["t1"]);
    act(() => shown[0]?.click());
    expect(windowFocused).toBe(1);
    expect(host.window.get(SELECTED_THREAD)).toBe("t2");
  });

  // spec: UI-192, UI-193
  test("with focus, another thread's changes queue notices; :notice opens the newest thread", () => {
    const { client, flush, host } = setup({ hasFocus: () => true });
    act(() => host.window.set(SELECTED_THREAD, "t1"));
    client.indexEvents({ kind: "thread_upserted", thread: thread("t2", "flaky", "w1", { needsAttention: true }) });
    flush();
    const notice = () => screen.getByTestId("mode-notice");
    expect([notice().dataset.tone, notice().dataset.thread]).toEqual(["attention", "t2"]);
    expect(notice().textContent).toContain("flaky");
    // It sits in the mode line, not over the view.
    expect(screen.getByTestId("mode-bar").contains(notice())).toBe(true);
    client.indexEvents({
      kind: "thread_upserted",
      thread: thread("t2", "flaky", "w1", { needsAttention: true, process: { state: "failed", message: "x" } }),
    });
    flush();
    expect(notice().dataset.tone).toBe("error");
    expect(notice().textContent).toContain("+1");
    expect(screen.getByTestId("live-region").textContent).toBe("flaky failed");
    act(() => {
      host.commands.run("notice.open");
    });
    expect(host.window.get(SELECTED_THREAD)).toBe("t2");
    // Visiting the thread clears all its notices.
    expect(screen.queryByTestId("mode-notice")).toBeNull();
  });

  // spec: UI-192
  test("a click on the notice opens its thread; visiting the thread clears it; notices expire", async () => {
    const { client, flush, host, user, noticeTimers } = setup({ hasFocus: () => true });
    act(() => host.window.set(SELECTED_THREAD, "t1"));
    client.indexEvents({ kind: "thread_upserted", thread: thread("t2", "flaky", "w1", { settled: false }) });
    flush();
    client.indexEvents({ kind: "thread_upserted", thread: thread("t2", "flaky", "w1") });
    flush();
    expect(screen.getByTestId("mode-notice").dataset.tone).toBe("ok");
    await user.click(screen.getByTestId("mode-notice"));
    expect(host.window.get(SELECTED_THREAD)).toBe("t2");
    expect(screen.queryByTestId("mode-notice")).toBeNull();
    // Visiting by any other way clears it too.
    client.indexEvents({ kind: "thread_upserted", thread: thread("t1", "checkout", "w1", { needsAttention: true }) });
    flush();
    expect(screen.getByTestId("mode-notice").dataset.thread).toBe("t1");
    act(() => host.window.set(SELECTED_THREAD, "t1"));
    expect(screen.queryByTestId("mode-notice")).toBeNull();
    // After a short time it goes away by itself.
    client.indexEvents({ kind: "thread_upserted", thread: thread("t2", "flaky", "w1", { needsAttention: true }) });
    flush();
    expect(screen.getByTestId("mode-notice").dataset.thread).toBe("t2");
    act(() => noticeTimers.run());
    expect(screen.queryByTestId("mode-notice")).toBeNull();
  });

  // spec: UI-192
  test("no notice about the thread the user is on while the window has focus", () => {
    const shown: string[] = [];
    const port: NotificationPort = {
      permission: () => "granted",
      requestPermission: async () => "granted",
      show: (notice) => shown.push(notice.title),
    };
    const { client, flush, host } = setup({ notifications: port, hasFocus: () => true });
    act(() => host.window.set(SELECTED_THREAD, "t1"));
    client.indexEvents({ kind: "thread_upserted", thread: thread("t1", "checkout", "w1", { needsAttention: true }) });
    flush();
    expect([screen.queryByTestId("mode-notice"), host.window.get(NOTICES), shown]).toEqual([null, [], []]);
  });

  // spec: UI-194, UI-1017
  test("a widget's notify goes to notify.send; when it fails, a mode-line notice with focus, a system notification without", async () => {
    let focused = true;
    const shown: Array<{ notice: Notice; click: () => void }> = [];
    const port: NotificationPort = {
      permission: () => "granted",
      requestPermission: async () => "granted",
      show: (notice, click) => shown.push({ notice, click }),
    };
    const { user, host, client } = inWorkspace(
      {},
      {
        registry: new Map([...registry, ["omfp:header", Notifying]]),
        notifications: port,
        hasFocus: () => focused,
      },
    );
    const sends = () => client.callsTo("notify.send");
    await user.click(screen.getByRole("button", { name: "notify" }));
    expect(sends().map((call) => call.params)).toEqual([
      { title: "Build", body: "is green", threadId: "t2", tag: "ci", urgency: "high" },
    ]);
    // The daemon shows it through the focused window's `notify` request (UI-936), not this call.
    expect(screen.queryByTestId("mode-notice")).toBeNull();
    // The call fails (the connection dropped): this window shows it itself.
    await act(async () => sends()[0]?.reject(new Error("connection lost")));
    expect(screen.getByTestId("mode-notice").dataset.tone).toBe("info");
    expect(screen.getByTestId("mode-notice").textContent).toContain("Build");
    expect(shown).toEqual([]);
    expect(screen.getByTestId("live-region").textContent).toBe("Build is green");
    focused = false;
    await user.click(screen.getByRole("button", { name: "notify" }));
    await act(async () => sends()[1]?.reject(new Error("connection lost")));
    expect(shown.map(({ notice }) => [notice.title, notice.body, notice.threadId, notice.tag, notice.tone])).toEqual([
      ["Build", "is green", "t2", "ci", "info"],
    ]);
    expect(host.window.get(NOTICES)).toHaveLength(1);
    act(() => shown[0]?.click());
    expect(host.window.get(SELECTED_THREAD)).toBe("t2");
  });

  // spec: UI-1017
  test("a widget's notify while disconnected shows in this window at once", async () => {
    const { user, client, flush } = inWorkspace({}, { registry: new Map([...registry, ["omfp:header", Notifying]]) });
    act(() => {
      client.model.setConnection({ kind: "reconnecting", attempt: 1, retryInMs: 1000, error: "connection lost" });
      client.notify();
    });
    flush();
    await user.click(screen.getByRole("button", { name: "notify" }));
    expect(client.callsTo("notify.send")).toEqual([]);
    expect(screen.getByTestId("mode-notice").textContent).toContain("Build");
  });

  // spec: UI-092, UI-160
  test("errors of failed actions show as error toasts, closed by their ×", async () => {
    const { host, user } = setup();
    act(() => host.window.set(ERRORS, [{ key: 1, text: "boom" }]));
    const shown = screen.getAllByTestId("error");
    expect(shown.map((error) => [error.textContent, error.dataset.tone, error.getAttribute("role")])).toEqual([
      ["boom", "error", "alert"],
    ]);
    await user.click(screen.getByTestId("toast-dismiss"));
    expect(screen.queryByTestId("toasts")).toBeNull();
  });

  // spec: UI-536
  test("error toasts go by themselves each on its own clock, held while focused, and stay in the messages", () => {
    jest.useFakeTimers();
    try {
      const { host } = renderWithHost(<Toasts />);
      const shown = () => screen.queryAllByTestId("error").length;
      const elapse = (ms: number) =>
        act(() => {
          jest.advanceTimersByTime(ms);
        });
      act(() => reportError(host, new Error("disk full")));
      elapse(ERROR_TOAST_MS / 2);
      act(() => reportError(host, new Error("No API key found for anthropic")));
      const details = screen.getByTestId("error-details");
      act(() => details.focus());
      // The first one goes; the second keeps its toast, its focus and its time.
      elapse(ERROR_TOAST_MS / 2);
      expect(shown()).toBe(1);
      expect(document.activeElement === screen.getByTestId("error-details")).toBe(true);
      elapse(10 * ERROR_TOAST_MS);
      expect(shown()).toBe(1);
      act(() => screen.getByTestId("error-details").blur());
      elapse(ERROR_TOAST_MS - 1);
      expect(shown()).toBe(1);
      elapse(1);
      expect(screen.queryByTestId("toasts")).toBeNull();
      expect(host.window.get(MESSAGES).map(({ tone, text }) => [tone, text])).toEqual([
        ["error", "disk full"],
        ["error", "No API key found for anthropic"],
      ]);
      // The running login's toast has no timer: it stays until the login ends.
      act(() =>
        host.window.set(LOGIN_RUN, {
          id: 1,
          providerId: "anthropic",
          name: "Anthropic",
          progress: undefined,
          cancelled: false,
        }),
      );
      elapse(60 * 60_000);
      expect(screen.getAllByTestId("login-progress").length).toBe(1);
    } finally {
      jest.useRealTimers();
    }
  });

  // spec: UI-536
  test("an error reported twice is two toasts, each going on its own clock", () => {
    jest.useFakeTimers();
    try {
      const { host } = renderWithHost(<Toasts />);
      const shown = () => screen.queryAllByTestId("error").map((error) => error.textContent);
      const elapse = (ms: number) =>
        act(() => {
          jest.advanceTimersByTime(ms);
        });
      act(() => reportError(host, new Error("disk full")));
      elapse(ERROR_TOAST_MS / 2);
      act(() => reportError(host, new Error("disk full")));
      expect(shown()).toEqual(["disk full", "disk full"]);
      elapse(ERROR_TOAST_MS / 2);
      expect(shown()).toEqual(["disk full"]);
      // The second keeps its own time: it goes 12 s after it showed, not 12 s after the first went.
      elapse(ERROR_TOAST_MS / 2 - 1);
      expect(shown()).toEqual(["disk full"]);
      elapse(1);
      expect(screen.queryByTestId("toasts")).toBeNull();
    } finally {
      jest.useRealTimers();
    }
  });
});

describe("daemon settings", () => {
  /** The daemon's settings with `ui` and `keymap`, the flavor's slots kept (the threads column's commands with them). */
  function settings(ui: Settings["ui"], keymap: Settings["keymap"] = [], error: string | null = null): Settings {
    return { ...FLAVOR_SETTINGS, ui, keymap, error };
  }

  // spec: UI-097, UI-094, UI-143
  test("fonts become inline font tokens on <html> as given, the chrome following code; removed again when unset", () => {
    const { client, flush } = setup();
    client.indexEvents({
      kind: "settings_changed",
      settings: settings({ fonts: { prose: "Iowan Old Style, serif", code: "Iosevka" } }),
    });
    flush();
    const style = document.documentElement.style;
    expect(style.getPropertyValue("--omfp-font-prose")).toBe("Iowan Old Style, serif");
    expect(style.getPropertyValue("--omfp-font-code")).toBe("Iosevka");
    expect(style.getPropertyValue("--omfp-font-ui")).toBe("");
    client.indexEvents({ kind: "settings_changed", settings: settings({}) });
    flush();
    expect(style.getPropertyValue("--omfp-font-prose")).toBe("");
  });

  // spec: UI-097, UI-094, UI-144
  test("the font size becomes the root font-size on <html>, 17px without one", () => {
    const { client, flush } = setup();
    const style = document.documentElement.style;
    expect(style.fontSize).toBe("17px");
    client.indexEvents({ kind: "settings_changed", settings: settings({ fontSize: 20 }) });
    flush();
    expect(style.fontSize).toBe("20px");
    client.indexEvents({ kind: "settings_changed", settings: settings({}) });
    flush();
    expect(style.fontSize).toBe("17px");
  });

  // spec: UI-097, UI-145
  test("motion becomes data-motion on <html>, full without one", () => {
    const { client, flush } = setup();
    const root = document.documentElement;
    expect(root.dataset.motion).toBe("full");
    client.indexEvents({ kind: "settings_changed", settings: settings({ motion: "reduced" }) });
    flush();
    expect(root.dataset.motion).toBe("reduced");
    client.indexEvents({ kind: "settings_changed", settings: settings({ motion: "none" }) });
    flush();
    expect(root.dataset.motion).toBe("none");
  });

  // spec: UI-145
  test("prefers-reduced-motion caps the effective level at none, live", () => {
    const original = window.matchMedia;
    const system = new SystemMotion();
    window.matchMedia = system.matchMedia;
    try {
      const { client, flush } = setup();
      const root = document.documentElement;
      client.indexEvents({ kind: "settings_changed", settings: settings({ motion: "reduced" }) });
      flush();
      expect(root.dataset.motion).toBe("reduced");
      act(() => system.set(true));
      expect(root.dataset.motion).toBe("none");
      act(() => system.set(false));
      expect(root.dataset.motion).toBe("reduced");
    } finally {
      window.matchMedia = original;
    }
  });

  // spec: UI-145, UI-091
  test("prefers-reduced-motion caps the motion the page loaded with before the first `index` snapshot", () => {
    const original = window.matchMedia;
    const system = new SystemMotion();
    system.set(true);
    window.matchMedia = system.matchMedia;
    try {
      const root = document.documentElement;
      root.dataset.motion = "full";
      const { client, flush } = setup({}, false);
      client.connected();
      flush();
      expect(root.dataset.motion).toBe("none");
    } finally {
      window.matchMedia = original;
    }
  });

  // spec: UI-097, UI-095
  test("keymap entries apply live over the defaults", () => {
    const { client, flush, host } = setup();
    document.body.focus();
    client.indexEvents({
      kind: "settings_changed",
      settings: settings({}, [
        ...FLAVOR_SETTINGS.keymap,
        { mode: "normal", keys: "j", command: "" },
        { mode: "normal", keys: "n", command: "thread.new" },
      ]),
    });
    flush();
    press("j");
    expect(host.window.get(SELECTED_THREAD)).toBeUndefined();
    press("k");
    expect(host.window.get(SELECTED_THREAD)).toBe("t2");
    press("n");
    expect(host.window.get(DRAFT_THREAD)).toEqual({ workspaceId: "w1" });
  });

  // spec: UI-097
  test("`:set` changes a setting through settings.set; a bad line is reported", async () => {
    const { client, host, user } = setup();
    press(":");
    await user.type(screen.getByTestId("command-line-input"), "set fonts.ui=Inter, sans-serif{Enter}");
    press(":");
    await user.type(screen.getByTestId("command-line-input"), "set font_size=18{Enter}");
    press(":");
    await user.type(screen.getByTestId("command-line-input"), "set keymap.insert.Ctrl-s=composer.send{Enter}");
    expect(client.callsTo("settings.set").map((call) => call.params)).toEqual([
      { ui: { fonts: { ui: "Inter, sans-serif" } } },
      { ui: { fontSize: 18 } },
      { keymap: [{ mode: "insert", keys: "Ctrl-s", command: "composer.send" }] },
    ]);
    press(":");
    await user.type(screen.getByTestId("command-line-input"), "set density=huge{Enter}");
    expect(host.window.get(ERRORS).map(({ text }) => text)).toEqual(["Invalid value for density: huge"]);
  });

  // spec: UI-097, UI-1062
  test("a failed user init file shows a banner until it loads again", () => {
    const { client, flush } = setup();
    client.indexEvents({ kind: "settings_changed", settings: settings({}, [], "line 3: unknown key `colour`") });
    flush();
    expect(screen.getByTestId("settings-error").textContent).toContain("line 3: unknown key `colour`");
    client.indexEvents({ kind: "settings_changed", settings: settings({}) });
    flush();
    expect(screen.queryByTestId("settings-error")).toBeNull();
  });

  // spec: UI-097, UI-096
  test("notifications `always` show even with focus, `never` shows none and asks no permission", () => {
    const shown: (string | undefined)[] = [];
    let requested = 0;
    const port: NotificationPort = {
      permission: () => "granted",
      requestPermission: async () => {
        requested += 1;
        return "granted";
      },
      show: (notification) => shown.push(notification.threadId),
    };
    const { client, flush } = setup({ notifications: port, hasFocus: () => true });
    client.indexEvents({ kind: "settings_changed", settings: settings({ notifications: "always" }) });
    flush();
    client.indexEvents({ kind: "thread_upserted", thread: thread("t1", "checkout", "w1", { needsAttention: true }) });
    flush();
    expect(shown).toEqual(["t1"]);
    client.indexEvents({ kind: "settings_changed", settings: settings({ notifications: "never" }) });
    flush();
    client.indexEvents({ kind: "thread_upserted", thread: thread("t2", "flaky", "w1", { needsAttention: true }) });
    flush();
    expect([shown, requested]).toEqual([["t1"], 0]);
  });
});

describe("views of the current workspace", () => {
  // spec: UI-905
  test("a workspace's left slot replaces the threads column with its widget; omfp:threads keeps the default", () => {
    const { client, flush, host } = setup();
    act(() => host.window.set(SELECTED_THREAD, "t1"));
    client.views("w1", { manifest: { ...MANIFEST, shell: { left: "omfp:header" } } });
    flush();
    const left = screen.getByTestId("left-column");
    expect(within(left).getByTestId("stub-header")).toBeDefined();
    expect(within(left).queryAllByTestId("workspace-section")).toEqual([]);
    client.viewsEvents("w1", { kind: "views_manifest", manifest: { ...MANIFEST, shell: { left: "omfp:threads" } } });
    flush();
    expect(within(screen.getByTestId("left-column")).queryByTestId("stub-header")).toBeNull();
    expect(within(screen.getByTestId("left-column")).queryAllByTestId("workspace-section").length).toBeGreaterThan(0);
  });

  // spec: UI-905
  test("the main and modeLine slots replace the view and the view switcher; the command line stays", () => {
    const { client, flush, host } = setup();
    act(() => host.window.set(SELECTED_THREAD, "t1"));
    client.views("w1", { manifest: { ...MANIFEST, shell: { main: "omfp:header", modeLine: "omfp:transcript" } } });
    flush();
    expect(within(screen.getByTestId("shell-main")).getByTestId("stub-header")).toBeDefined();
    expect(screen.queryAllByTestId("view")).toEqual([]);
    expect(within(screen.getByTestId("shell-modeLine")).getByTestId("stub-transcript")).toBeDefined();
    expect(screen.queryAllByTestId("mode-views")).toEqual([]);
    press(":");
    expect(screen.getByTestId("command-line-input")).toBeDefined();
  });

  // spec: UI-1250
  test("a shell slot a widget draws (the chat's rail) shows the workspace's widget for it, else the user's init file's", () => {
    const { client, flush, host } = setup({ registry: new Map([...registry, ["omfp:railhost", RailHost]]) });
    act(() => host.window.set(SELECTED_THREAD, "t1"));
    const views = { work: { layout: "omfp:railhost" } };
    client.views("w1", { manifest: { default: "work", views, shell: { transcriptRail: "omfp:header" } } });
    flush();
    const slot = () => within(screen.getByTestId("rail-host"));
    expect(slot().getByTestId("stub-header")).toBeDefined();
    expect(slot().getByTestId("widget").dataset.path).toBe("shell.transcriptRail");
    // Without the workspace's, the user's init file's (a flavor's); with neither, nothing.
    client.indexEvents({
      kind: "settings_changed",
      settings: { ...FLAVOR_SETTINGS, shell: { transcriptRail: "omfp:workspace" } },
    });
    client.viewsEvents("w1", { kind: "views_manifest", manifest: { default: "work", views } });
    flush();
    expect(slot().getByTestId("stub-workspace")).toBeDefined();
    client.indexEvents({ kind: "settings_changed", settings: { ...FLAVOR_SETTINGS, shell: {} } });
    flush();
    expect(screen.getByTestId("rail-host").children.length).toBe(0);
  });

  // spec: UI-100
  test("the frame follows the current workspace's views topic; the default view until it answers", async () => {
    const { client, flush, host } = setup();
    expect(client.subscribed.filter((topic) => topic.startsWith("views/"))).toEqual([]);
    act(() => host.window.set(SELECTED_THREAD, "t1"));
    expect(client.subscribed).toContain("views/w1");
    expect(screen.getByTestId("view").dataset.view).toBe("default");
    client.views("w1", { manifest: MANIFEST });
    flush();
    expect(screen.getByTestId("view").dataset.view).toBe("work");
    expect(shownWidgets()).toEqual(["omfp:chat", "omfp:workspace"]);
    // The draft thread's workspace is current once no thread is selected.
    act(() => {
      host.window.set(SELECTED_THREAD, undefined);
      host.window.set(DRAFT_THREAD, { workspaceId: "w2" });
    });
    await released();
    expect(client.unsubscribed).toContain("views/w1");
    expect(client.subscribed).toContain("views/w2");
    expect(screen.getByTestId("view").dataset.view).toBe("default");
    client.views("w2");
    flush();
    expect(screen.getByTestId("view").dataset.view).toBe("default");
  });

  // spec: UI-100
  test("the user's default view stands in until the views arrive: the same view then neither swaps nor remounts the chat", () => {
    const { client, flush, host } = setup({ registry: new Map([...registry, ["omfp:chat", StubComposer]]) });
    act(() => host.window.set(SELECTED_THREAD, "t1"));
    // The flavor's view (`Settings.views.default`), the canvas on the side, not the core's header over the chat.
    expect(screen.getByTestId("view").dataset.view).toBe("default");
    expect(shownWidgets()).toContain("omfp:canvas");
    const input = screen.getByTestId("stub-input");
    act(() => input.focus());
    client.views("w1");
    flush();
    expect(screen.getByTestId("stub-input")).toBe(input);
    expect(document.activeElement).toBe(input);
  });

  // spec: UI-100, UI-1120
  test("with no thread selected, the user's default view renders the user's widgets: no unknown widget", () => {
    const { client, flush } = setup();
    const canvas = { name: "canvas", source: "user" as const, version: "u1", entry: "c/canvas/index.ts" };
    client.index({ workspaces: [workspace("w1"), workspace("w2")], threads, widgets: [canvas] });
    flush();
    expect(screen.getByTestId("view").dataset.view).toBe("default");
    const slot = screen.getAllByTestId("widget").find((widget) => widget.dataset.widget === "omfp:canvas");
    expect(slot?.dataset.source).toBe("user");
    expect(slot?.querySelectorAll('[data-testid="widget-error"]').length).toBe(0);
    expect(screen.queryAllByText("Unknown widget omfp:canvas").length).toBe(0);
  });

  // spec: UI-1110, AGT-395
  test("the view tabs follow the manifest's order, not the ids'; without a default the first one shows", () => {
    const { views } = MANIFEST;
    inWorkspace({ manifest: { views: { work: views.work, lean: views.lean, review: views.review } } });
    const tabs = screen.getAllByTestId("mode-view");
    expect(tabs.map((tab) => tab.textContent)).toEqual(["Work", "Lean", "Review"]);
    expect(screen.getByTestId("view").dataset.view).toBe("work");
  });

  // spec: UI-1211, UI-905
  test("with no thread selected, a slot the user's init file fills with a module renders the user's widget shell.<slot>", () => {
    const { client, flush } = setup();
    const left = { name: "shell.left", source: "user" as const, version: "u1", entry: "c/left/index.tsx" };
    client.index({
      workspaces: [workspace("w1"), workspace("w2")],
      threads,
      widgets: [left],
      settings: { ui: {}, keymap: [], error: null, shell: { left: "./widgets/shell.left" } },
    });
    flush();
    const slot = within(screen.getByTestId("left-column"))
      .getAllByTestId("widget")
      .find((widget) => widget.dataset.widget === "./widgets/shell.left");
    expect(slot?.dataset.source).toBe("user");
    expect(slot?.querySelectorAll('[data-testid="widget-error"]').length).toBe(0);
    expect(screen.queryAllByText("Unknown widget ./widgets/shell.left").length).toBe(0);
    expect(within(screen.getByTestId("left-column")).queryAllByTestId("workspace-section").length).toBe(0);
  });

  // spec: UI-1265, UI-1120
  test("flavor controls use ordinary widget resolution before and after a workspace is selected", async () => {
    const widget = (name: string, source: "user" | "workspace", version: string) => ({
      name,
      source,
      entry: "index.tsx",
      version,
    });
    const base = testHost(undefined, {
      importer: async (url) => ({
        default: url.endsWith("/f1/index.tsx")
          ? url.includes("/views/")
            ? ViewsWidget
            : AreasWidget
          : stub(url.includes("/user/") ? "user-control" : "workspace-control"),
      }),
    });
    const stop = installResizeObserver();
    try {
      const { client, host, flush } = renderWithHost(<CoreFrame registry={registry} />, base);
      client.connected();
      client.flavor = false;
      client.index({ workspaces: [workspace("w1")], threads });
      flush();
      resize(screen.getByTestId("app"), 640);
      expect(screen.queryAllByTestId("shell-modeLine").length).toBe(0);
      expect(screen.queryAllByTestId("shell-phoneBar").length).toBe(0);

      client.flavor = true;
      const userWidgets = (version: string) => [widget("views", "user", version), widget("areas", "user", version)];
      client.index({ workspaces: [workspace("w1")], threads, widgets: userWidgets("f1") });
      flush();
      const slots = () => [screen.getByTestId("shell-modeLine"), screen.getByTestId("shell-phoneBar")];
      await waitFor(() => {
        expect(within(screen.getByTestId("shell-modeLine")).queryAllByTestId("mode-view-pick").length).toBe(1);
        expect(within(screen.getByTestId("shell-phoneBar")).queryAllByTestId("area-bar").length).toBe(1);
        expect(slots().map((slot) => within(slot).getByTestId("widget").dataset.source)).toEqual(["user", "user"]);
      });
      client.indexEvents({ kind: "widgets_changed", widgets: userWidgets("u1") });
      flush();
      await waitFor(() => {
        expect(slots().map((slot) => within(slot).queryAllByTestId("stub-user-control").length)).toEqual([1, 1]);
      });
      act(() => host.window.set(SELECTED_THREAD, "t1"));
      client.views("w1", { widgets: [widget("views", "workspace", "w1"), widget("areas", "workspace", "w1")] });
      flush();
      await waitFor(() => {
        expect(slots().map((slot) => within(slot).queryAllByTestId("stub-workspace-control").length)).toEqual([1, 1]);
      });
    } finally {
      stop();
    }
  });

  // spec: UI-1110, UI-301
  test("the mode line's view tabs list views by title in the manifest's order; a click switches the thread's view; so does `:view <id>`", async () => {
    const { client, flush, host, user } = inWorkspace({ manifest: MANIFEST });
    const tabs = () => screen.getAllByTestId("mode-view");
    expect(tabs().map((tab) => tab.textContent)).toEqual(["Lean", "Review", "Work"]);
    expect(tabs().map((tab) => tab.getAttribute("aria-current"))).toEqual([null, null, "true"]);
    expect(screen.getByTestId("mode-views").getAttribute("aria-label")).toBe("Views");
    await user.click(tabs()[1] ?? document.body);
    expect(host.window.get(VIEW_CHOICES).threads).toEqual([{ threadId: "t1", viewId: "review" }]);
    expect(screen.getByTestId("view").dataset.view).toBe("review");
    expect(tabs().map((tab) => tab.dataset.current ?? "")).toEqual(["", "true", ""]);
    press(":");
    await user.type(screen.getByTestId("command-line-input"), "view lean{Enter}");
    expect(screen.getByTestId("view").dataset.view).toBe("lean");
    // The chosen view goes away: the manifest's default shows.
    client.viewsEvents("w1", {
      kind: "views_manifest",
      manifest: { ...MANIFEST, views: { work: MANIFEST.views.work, review: MANIFEST.views.review } },
    });
    flush();
    expect(screen.getByTestId("view").dataset.view).toBe("work");
    press(":");
    await user.type(screen.getByTestId("command-line-input"), "view gone{Enter}");
    expect(host.window.get(ERRORS).map(({ text }) => text)).toEqual(["No view gone"]);
  });

  // spec: UI-302, UI-431
  test("`] v` and `[ v` cycle views; Space v fuzzy filtering, arrows and Enter commit a view", async () => {
    const { host, user } = inWorkspace({ manifest: MANIFEST });
    const shown = () => screen.getByTestId("view").dataset.view;
    expect(shown()).toBe("work");
    press("]");
    press("v");
    expect(shown()).toBe("lean");
    press("[");
    press("v");
    expect(shown()).toBe("work");
    press("[");
    press("v");
    expect(shown()).toBe("review");
    press(" ");
    press("v");
    const input = screen.getByTestId("view-picker-input") as HTMLInputElement;
    await user.type(input, "ln");
    expect(screen.getAllByTestId("view-picker-option").map((option) => option.dataset.id)).toEqual(["lean"]);
    await user.keyboard("{Enter}");
    expect(shown()).toBe("lean");
    expect(host.window.get(VIEW_CHOICES)).toEqual({ threads: [{ threadId: "t1", viewId: "lean" }] });
  });

  // spec: UI-302
  test("Alt-l and Alt-h cycle views like `] v` and `[ v`", () => {
    inWorkspace({ manifest: MANIFEST });
    const shown = () => screen.getByTestId("view").dataset.view;
    press("l", { altKey: true, code: "KeyL" });
    expect(shown()).toBe("lean");
    press("h", { altKey: true, code: "KeyH" });
    press("h", { altKey: true, code: "KeyH" });
    expect(shown()).toBe("review");
  });

  // spec: UI-302, UI-431
  test("the view picker cancels without changing the view, wraps arrows and never resets views.json", async () => {
    const { client, user } = inWorkspace({ manifest: MANIFEST });
    press(" ");
    press("v");
    await user.keyboard("{ArrowUp}{Escape}");
    expect(screen.getByTestId("view").dataset.view).toBe("work");
    press(" ");
    press("v");
    await user.keyboard("{ArrowDown}{Enter}");
    expect(screen.getByTestId("view").dataset.view).toBe("lean");
    expect(client.callsTo("views.set")).toEqual([]);
    expect(screen.queryAllByTestId("view-reset-dialog").length).toBe(0);
  });

  // spec: UI-302
  test("1–9 choose the matching numbered view, including after filtering; a single view remains pickable", async () => {
    const views = Object.fromEntries(
      Array.from({ length: 10 }, (_, at) => [
        `view-${String(at + 1).padStart(2, "0")}`,
        { ...MANIFEST.views.work, title: at === 9 ? "Release" : `View ${at + 1}` },
      ]),
    );
    const { user } = inWorkspace({ manifest: { default: "view-01", views } });
    press(" ");
    press("v");
    expect(
      screen.getAllByTestId("view-picker-option").map((option) => option.querySelector("kbd")?.textContent),
    ).toEqual(["1", "2", "3", "4", "5", "6", "7", "8", "9", undefined]);
    await user.keyboard("9");
    expect(screen.getByTestId("view").dataset.view).toBe("view-09");
    press(" ");
    press("v");
    await user.type(screen.getByTestId("view-picker-input"), "rls");
    await user.keyboard("9");
    expect((screen.getByTestId("view-picker-input") as HTMLInputElement).value).toBe("rls");
    await user.keyboard("1");
    expect(screen.getByTestId("view").dataset.view).toBe("view-10");
    cleanup();
    const single = inWorkspace({ manifest: { default: "work", views: { work: MANIFEST.views.work } } });
    act(() => {
      single.host.commands.run("view.pick");
    });
    await single.user.keyboard("1");
    expect(screen.getByTestId("view").dataset.view).toBe("work");
    expect(screen.queryAllByTestId("view-picker-input").length).toBe(0);
  });

  // spec: UI-302, UI-367
  test("the views chosen per thread are kept in localStorage: a reload shows each thread with its view", () => {
    const stored = new Map<string, string>();
    const storage = {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => stored.set(key, value),
    };
    const first = inWorkspace({ manifest: MANIFEST }, {}, { storage });
    act(() => first.host.commands.run("view.switch", ["review"]));
    select(first, "t2");
    act(() => first.host.commands.run("view.switch", ["lean"]));
    expect(JSON.parse(stored.get("omfp.viewChoices") ?? "null")).toEqual({
      threads: [
        { threadId: "t1", viewId: "review" },
        { threadId: "t2", viewId: "lean" },
      ],
    });
    cleanup();

    const reloaded = inWorkspace({ manifest: MANIFEST }, {}, { storage });
    expect(shownView()).toBe("review");
    select(reloaded, "t2");
    expect(shownView()).toBe("lean");
  });

  // spec: UI-367
  test("each thread keeps its view; a thread never shown and a new thread's draft open on the default view; the thread created from the draft keeps the draft's view", async () => {
    const test = inWorkspace({ manifest: MANIFEST });
    const { client, flush, host, user } = test;
    client.indexEvents(
      { kind: "thread_upserted", thread: thread("t3", "fresh", "w1") },
      { kind: "thread_upserted", thread: thread("t4", "other", "w2") },
    );
    flush();
    expect(shownView()).toBe("work");
    // The tab switches the selected thread's view.
    await user.click(screen.getAllByTestId("mode-view")[1] ?? document.body);
    expect(shownView()).toBe("review");
    // Another thread of the workspace, never shown: the default view; `:view` switches it alone.
    select(test, "t2");
    expect(shownView()).toBe("work");
    press(":");
    await user.type(screen.getByTestId("command-line-input"), "view lean{Enter}");
    expect(shownView()).toBe("lean");
    select(test, "t1");
    expect(shownView()).toBe("review");
    select(test, "t2");
    expect(shownView()).toBe("lean");
    select(test, "t3");
    expect(shownView()).toBe("work");
    // New thread from a thread on another view: the draft opens on the default view.
    select(test, "t1");
    act(() => host.commands.run("thread.new"));
    flush();
    expect([host.window.get(SELECTED_THREAD), host.window.get(DRAFT_THREAD)?.workspaceId]).toEqual([undefined, "w1"]);
    expect(shownView()).toBe("work");
    // A view chosen on the draft is its own; the thread created from it keeps it.
    press("]");
    press("v");
    expect(shownView()).toBe("lean");
    act(() => host.window.set(DRAFT_MESSAGE, { ...host.window.get(DRAFT_MESSAGE), text: "hello" }));
    // Back to the kept draft from another thread: its own view still.
    select(test, "t1");
    expect(shownView()).toBe("review");
    act(() => host.commands.run("thread.new"));
    flush();
    expect(shownView()).toBe("lean");
    let sent: Promise<boolean> = Promise.resolve(false);
    act(() => {
      sent = threadActions(host).sendDraft();
    });
    // Reopening the draft while it is being created keeps its view for the created thread.
    act(() => host.commands.run("thread.new"));
    await act(async () => {
      client.callsTo("threads.create")[0]?.resolve(thread("t9", "", "w1"));
      await sent;
    });
    flush();
    expect(host.window.get(SELECTED_THREAD)).toBe("t9");
    // The window shows the created thread's workspace once the index lists it (UI-100).
    client.indexEvents({ kind: "thread_upserted", thread: thread("t9", "", "w1") });
    client.views("w1", { manifest: MANIFEST });
    flush();
    expect(shownView()).toBe("lean");
    // Back to the thread the draft was opened from: its own view.
    select(test, "t1");
    expect(shownView()).toBe("review");
    // The next draft opens on the default view again.
    act(() => host.commands.run("thread.new"));
    flush();
    expect(shownView()).toBe("work");
    select(test, "t9");
    expect(shownView()).toBe("lean");
    // Another workspace starts on its default view.
    select(test, "t4");
    client.views("w2", { manifest: MANIFEST });
    flush();
    expect(shownView()).toBe("work");
  });

  // spec: UI-367
  test("a thread whose view is gone shows the default view and gets its own back", () => {
    const test = inWorkspace({ manifest: MANIFEST });
    const { client, flush, host } = test;
    act(() => host.commands.run("view.switch", ["review"]));
    select(test, "t2");
    act(() => host.commands.run("view.switch", ["lean"]));
    select(test, "t1");
    const manifest = (views: Partial<typeof MANIFEST.views>) => {
      client.viewsEvents("w1", { kind: "views_manifest", manifest: { ...MANIFEST, views } });
      flush();
    };
    manifest({ work: MANIFEST.views.work, lean: MANIFEST.views.lean });
    expect(shownView()).toBe("work");
    manifest(MANIFEST.views);
    expect(shownView()).toBe("review");
    select(test, "t2");
    expect(shownView()).toBe("lean");
  });

  // spec: UI-367
  test("the views of threads the index no longer lists are dropped", () => {
    const test = inWorkspace({ manifest: MANIFEST });
    const { client, flush, host } = test;
    act(() => host.commands.run("view.switch", ["review"]));
    select(test, "t2");
    act(() => host.commands.run("view.switch", ["lean"]));
    select(test, undefined);
    client.indexEvents({ kind: "thread_removed", threadId: "t1" });
    flush();
    expect(host.window.get(VIEW_CHOICES)).toEqual({ threads: [{ threadId: "t2", viewId: "lean" }] });
    client.indexEvents({ kind: "thread_removed", threadId: "t2" }, { kind: "workspace_removed", workspaceId: "w1" });
    flush();
    expect(host.window.get(VIEW_CHOICES)).toEqual({ threads: [] });
  });

  // spec: AGT-011
  test("an invalid manifest shows the window's check's error above the default view, until a valid one arrives", () => {
    const { client, flush } = inWorkspace({
      manifest: { views: { broken: { title: "Broken", layout: ["row", {}] } } },
    });
    expect(screen.getByTestId("view-error").textContent).toBe(
      "The view is invalid, showing the default view: views.broken.layout: row has no children",
    );
    expect(screen.getByTestId("view").dataset.view).toBe("default");
    client.viewsEvents("w1", { kind: "views_manifest", manifest: MANIFEST });
    flush();
    expect(screen.queryByTestId("view-error")).toBeNull();
    expect(screen.getByTestId("view").dataset.view).toBe("work");
  });

  // spec: AGT-015, AGT-022
  test("a view without built-in chat or interactions gets the safety net; a workspace override does not count", () => {
    const { client, flush, host } = inWorkspace({ manifest: MANIFEST });
    expect(screen.queryByTestId("safety-net")).toBeNull();
    act(() => chooseView(host, "lean"));
    expect(screen.getByTestId("safety-net")).toBeDefined();
    act(() => chooseView(host, "work"));
    expect(screen.queryByTestId("safety-net")).toBeNull();
    client.viewsEvents("w1", {
      kind: "views_widgets",
      widgets: [{ name: "chat", source: "workspace", version: "v1", entry: "index.tsx" }],
    });
    flush();
    expect(screen.getByTestId("safety-net")).toBeDefined();
  });
});

describe("window reports", () => {
  // spec: AGT-026
  test("the window reports the workspace and views position it shows, and reports again after a reconnect", () => {
    const test = setup();
    expect(test.reports()).toEqual([{ workspaceId: null, views: null, widgets: [], fileErrors: [] }]);

    act(() => test.host.window.set(SELECTED_THREAD, "t1"));
    test.flush();
    test.client.views("w1", {});
    test.flush();
    expect(test.reports().at(-1)).toEqual({
      workspaceId: "w1",
      views: { epoch: "e1", seq: 0 },
      widgets: [],
      fileErrors: [],
    });
    test.client.viewsEvents("w1", { kind: "widget_stored", instance: "x", key: "k", value: 1 });
    test.flush();
    expect(test.reports().at(-1)).toEqual({
      workspaceId: "w1",
      views: { epoch: "e1", seq: 1 },
      widgets: [],
      fileErrors: [],
    });
    const sent = test.reports().length;

    act(() => test.client.model.setConnection({ kind: "reconnecting", attempt: 1, retryInMs: 500, error: "closed" }));
    test.client.notify();
    test.flush();
    expect(test.reports().length).toBe(sent);
    test.client.connected();
    test.flush();
    // The daemon forgot the closed connection's report: the same report goes out again.
    expect(test.reports().slice(sent)).toEqual([
      { workspaceId: "w1", views: { epoch: "e1", seq: 1 }, widgets: [], fileErrors: [] },
    ]);
  });
});

describe("adding a widget", () => {
  /** The manifests written so far. */
  function written({ client }: { client: FakeClient }): unknown[] {
    return client.callsTo("views.set").map((call) => call.params);
  }

  /** In `w1` with `state`; `views.set` succeeds unless `answer` is false. */
  function adding(state: Partial<ViewsState> = {}, answer = true) {
    const test = inWorkspace(state);
    if (answer) {
      test.client.answers.set("views.set", () => ({}));
    }
    return test;
  }

  // spec: UI-300, UI-520
  test("`:widget add ` completes built-ins and workspace widgets; the widget goes to the current view, written", async () => {
    const test = adding({
      manifest: MANIFEST,
      widgets: [
        { name: "tests", source: "workspace", version: "a", entry: "index.tsx" },
        { name: "clock", source: "workspace", version: "b", entry: "index.ts" },
      ],
    });
    const { client, flush, user } = test;
    press(":");
    await user.type(screen.getByTestId("command-line-input"), "widget ");
    expect(screen.getAllByTestId("command-option").map((option) => option.getAttribute("data-value"))).toEqual([
      "widget add",
      "widget copy",
    ]);
    await user.type(screen.getByTestId("command-line-input"), "add ");
    expect(screen.getAllByTestId("command-option").map((option) => option.getAttribute("data-value"))).toEqual([
      "widget add omfp:header",
      "widget add omfp:chat",
      "widget add omfp:workspace",
      "widget add omfp:transcript",
      "widget add omfp:views",
      "widget add omfp:areas",
      "widget add ./widgets/tests",
      "widget add ./widgets/clock",
    ]);
    await user.type(screen.getByTestId("command-line-input"), "./widgets/clock{Enter}");
    const manifest = {
      ...MANIFEST,
      views: {
        ...MANIFEST.views,
        work: { title: "Work", layout: ["row", {}, "omfp:chat", "omfp:workspace", "./widgets/clock"] },
      },
    };
    expect(written(test)).toEqual([{ workspaceId: "w1", manifest }]);
    const added = "Added ./widgets/clock to view work until the next reload; declare it in .omfp/init.ts to keep it";
    await waitFor(() => expect(screen.getByTestId("live-region").textContent).toBe(added));
    expect(screen.getAllByTestId("success").map((success) => success.textContent)).toEqual([added]);
    // Rendering follows the daemon's push, not the local change.
    expect(shownWidgets()).toEqual(["omfp:chat", "omfp:workspace"]);
    client.viewsEvents("w1", { kind: "views_manifest", manifest });
    flush();
    expect(shownWidgets()).toEqual(["omfp:chat", "omfp:workspace", "./widgets/clock"]);
  });

  // spec: UI-300, UI-1000
  test("without views.json (no flavor's view either) the core's default view is written with the widget at its end", async () => {
    const test = adding({ manifest: null });
    press(":");
    await test.user.type(screen.getByTestId("command-line-input"), "widget add omfp:transcript{Enter}");
    expect(written(test)).toEqual([
      {
        workspaceId: "w1",
        manifest: {
          ...DEFAULT_MANIFEST,
          views: {
            default: {
              title: "Default",
              layout: ["col", {}, "omfp:header", ["tabs", { id: "main" }, "omfp:chat"], "omfp:transcript"],
            },
          },
        },
      },
    ]);
  });

  // spec: UI-300
  test("failed or refused writes land in the error list; an invalid views.json is never overwritten", async () => {
    const failing = adding({ manifest: MANIFEST }, false);
    press(":");
    await failing.user.type(screen.getByTestId("command-line-input"), "widget add omfp:header{Enter}");
    const [pending] = failing.client.callsTo("views.set");
    await act(async () => pending?.reject(new Error("views.json: permission denied")));
    expect(failing.host.window.get(ERRORS).map(({ text }) => text)).toEqual(["views.json: permission denied"]);
    cleanup();
    const invalid = adding({ manifest: { views: {} } });
    press(":");
    await invalid.user.type(screen.getByTestId("command-line-input"), "widget add omfp:header{Enter}");
    expect(written(invalid)).toEqual([]);
    expect(invalid.host.window.get(ERRORS).map(({ text }) => text)).toEqual([
      "The layout cannot change while the views manifest is invalid: fix it first",
    ]);
    cleanup();
    const none = setup();
    press(":");
    await none.user.type(screen.getByTestId("command-line-input"), "widget add omfp:header{Enter}");
    expect(none.host.window.get(ERRORS).map(({ text }) => text)).toEqual(["No current workspace"]);
  });
});

describe("widget copy", () => {
  // spec: UI-106, UI-520
  test("`:widget copy <reference> [<name>]` copies into the current workspace; a success toast says ./widgets/<name>", async () => {
    const { client, host, user } = setup();
    press(":");
    await user.type(screen.getByTestId("command-line-input"), "widget copy omfp:workspace{Enter}");
    expect(host.window.get(ERRORS).map(({ text }) => text)).toEqual(["No current workspace"]);
    act(() => host.window.set(ERRORS, []));
    act(() => host.window.set(SELECTED_THREAD, "t1"));
    client.answers.set("widgets.copy", () => ({ name: "board" }));
    press(":");
    await user.type(screen.getByTestId("command-line-input"), "widget copy omfp:workspace board{Enter}");
    expect(client.callsTo("widgets.copy").map((call) => call.params)).toEqual([
      { workspaceId: "w1", widget: "omfp:workspace", name: "board" },
    ]);
    await waitFor(() => expect(screen.getByTestId("live-region").textContent).toBe("Copied to ./widgets/board"));
    expect(screen.getAllByTestId("success").map((success) => success.textContent)).toEqual([
      "Copied to ./widgets/board",
    ]);
    client.answers.delete("widgets.copy");
    press(":");
    await user.type(screen.getByTestId("command-line-input"), "widget copy omfp:clock{Enter}");
    const [, failing] = client.callsTo("widgets.copy");
    expect(failing?.params).toEqual({ workspaceId: "w1", widget: "omfp:clock" });
    await act(async () => failing?.reject(new Error("./widgets/clock already exists")));
    expect(host.window.get(ERRORS).map(({ text }) => text)).toEqual(["./widgets/clock already exists"]);
    press(":");
    await user.type(screen.getByTestId("command-line-input"), "widget paste{Enter}");
    expect(host.window.get(ERRORS).map(({ text }) => text)).toEqual([
      "./widgets/clock already exists",
      "Usage: :widget add <reference> | :widget copy <reference> [<name>]",
    ]);
  });

  // spec: UI-1103, UI-1104, UI-520
  test("`:view-reset` asks first; only Reset drops the live changes with views.reset, with a success toast", async () => {
    const { client, host, user } = setup();
    press(":");
    await user.type(screen.getByTestId("command-line-input"), "view-reset{Enter}");
    expect(host.window.get(ERRORS).map(({ text }) => text)).toEqual(["No current workspace"]);
    act(() => host.window.set(ERRORS, []));
    act(() => host.window.set(SELECTED_THREAD, "t1"));
    client.views("w1", { manifest: null });
    client.answers.set("views.reset", () => ({}));
    press(":");
    await user.type(screen.getByTestId("command-line-input"), "view-reset{Enter}");
    expect(screen.getByTestId("view-reset-dialog").textContent).toContain("Reset the views?");
    expect(screen.getByTestId("view-reset-dialog").textContent).toContain(
      "go back to what its init files declare, in every window",
    );
    await user.click(screen.getByTestId("cancel-view-reset"));
    expect(screen.queryAllByTestId("view-reset-dialog")).toEqual([]);
    expect(client.callsTo("views.reset")).toEqual([]);
    act(() => {
      host.commands.run("view.reset");
    });
    await user.click(screen.getByTestId("confirm-view-reset"));
    expect(client.callsTo("views.reset").map((call) => call.params)).toEqual([{ workspaceId: "w1" }]);
    await waitFor(() =>
      expect(screen.getByTestId("live-region").textContent).toBe("Views reset to what the init files declare"),
    );
    expect(host.window.get(SUCCESSES).map((success) => success.text)).toEqual([
      "Views reset to what the init files declare",
    ]);
    client.answers.delete("views.reset");
    act(() => {
      host.commands.run("view.reset");
    });
    await user.click(screen.getByTestId("confirm-view-reset"));
    const [, failing] = client.callsTo("views.reset");
    await act(async () => failing?.reject(new Error("disk full")));
    expect(host.window.get(ERRORS).map(({ text }) => text)).toEqual(["disk full"]);
  });
});

describe("responsive frame", () => {
  let restore = () => {};
  beforeEach(() => {
    restore = installResizeObserver();
  });
  afterEach(() => restore());

  // spec: UI-905, UI-204
  test("on a phone a main slot is the chat area and a phoneBar slot takes the place of the area bar (omfp:areas)", () => {
    const { client, flush, host } = setup();
    act(() => host.window.set(SELECTED_THREAD, "t1"));
    client.views("w1", { manifest: { ...MANIFEST, shell: { main: "omfp:header", phoneBar: "omfp:workspace" } } });
    flush();
    // Wide: no phone bar.
    expect(screen.queryAllByTestId("shell-phoneBar")).toEqual([]);
    const app = screen.getByTestId("app");
    resize(app, 390);
    expect(app.dataset.layout).toBe("mobile");
    expect(within(screen.getByTestId("shell-phoneBar")).getByTestId("stub-workspace")).toBeDefined();
    expect(screen.queryAllByTestId("area-button")).toEqual([]);
    expect(within(screen.getByTestId("shell-main")).getByTestId("stub-header")).toBeDefined();
  });

  // spec: UI-906, UI-204
  test('a widget declaring `provides: ["chat"]` is the chat area on a phone, as omfp:chat is', () => {
    const { client, flush, host } = setup();
    act(() => host.window.set(SELECTED_THREAD, "t1"));
    const layout = ["row", {}, "omfp:workspace", ["omfp:header", { provides: ["chat"] }]];
    client.views("w1", { manifest: { views: { mine: { title: "Mine", layout } } } });
    flush();
    resize(screen.getByTestId("app"), 390);
    // The chat area is the widget providing `chat`; the other cell is hidden (the side area).
    expect(screen.getByTestId("stub-header").closest("[hidden]")).toBeNull();
    expect(screen.getByTestId("stub-workspace").closest("[hidden]")).not.toBeNull();
  });

  // spec: UI-200, UI-201, UI-207
  test("a narrow frame folds the left column into a strip that opens over the view; Escape, a press outside or a pick closes it", async () => {
    const { client, flush, host, user } = setup();
    const app = screen.getByTestId("app");
    const column = screen.getByTestId("left-column");
    const open = () => column.dataset.open === "true";
    expect(app.dataset.layout).toBe("wide");
    expect([screen.queryAllByTestId("left-splitter").length, screen.queryAllByTestId("left-strip").length]).toEqual([
      1, 0,
    ]);
    resize(app, 900);
    expect(app.dataset.layout).toBe("narrow");
    expect([screen.queryAllByTestId("left-splitter").length, screen.queryAllByTestId("left-strip").length]).toEqual([
      0, 1,
    ]);
    client.indexEvents({ kind: "thread_upserted", thread: thread("t2", "flaky", "w1", { needsAttention: true }) });
    flush();
    expect(screen.getAllByTestId("strip-thread").map((button) => button.dataset.threadId)).toEqual(["t2"]);
    expect(open()).toBe(false);
    await user.click(screen.getByTestId("left-toggle"));
    expect(open()).toBe(true);
    expect(screen.getByTestId("left-toggle").getAttribute("aria-expanded")).toBe("true");
    press("Escape");
    expect(open()).toBe(false);
    // Closing gave the focus back to the strip's toggle (compared by test id: a failing diff of an element prints its
    // whole React fiber graph); the keys work from anywhere.
    expect(document.activeElement?.getAttribute("data-testid")).toBe("left-toggle");
    act(() => (document.activeElement as HTMLElement | null)?.blur());
    press(" ");
    press("t");
    expect(open()).toBe(true);
    act(() => {
      fireEvent.pointerDown(screen.getByTestId("view"));
    });
    expect(open()).toBe(false);
    await user.click(screen.getByTestId("left-toggle"));
    expect(open()).toBe(true);
    await user.click(screen.getByTestId("strip-thread"));
    expect(host.window.get(SELECTED_THREAD)).toBe("t2");
    expect(open()).toBe(false);
    resize(app, 1400);
    expect(app.dataset.layout).toBe("wide");
    expect(screen.queryAllByTestId("left-strip").length).toBe(0);
  });

  // spec: UI-200, UI-204
  test("a phone shows one area at a time from the bottom bar, without splitters; picking a thread goes back to the chat", async () => {
    const { client, flush, host, user } = setup();
    act(() => host.window.set(SELECTED_THREAD, "t1"));
    client.views("w1");
    flush();
    const app = screen.getByTestId("app");
    resize(app, 390);
    expect(app.dataset.layout).toBe("mobile");
    const areas = () =>
      screen.getAllByTestId("area-button").map((button) => [button.dataset.area, button.getAttribute("aria-pressed")]);
    expect(areas()).toEqual([
      ["threads", "false"],
      ["chat", "true"],
      ["side", "false"],
    ]);
    expect([screen.queryAllByTestId("splitter").length, screen.queryAllByTestId("left-splitter").length]).toEqual([
      0, 0,
    ]);
    expect(screen.getByTestId("view").dataset.area).toBe("chat");
    await user.click(screen.getAllByTestId("area-button")[2] ?? document.body);
    expect(screen.getByTestId("view").dataset.area).toBe("side");
    expect(areas()[2]).toEqual(["side", "true"]);
    await user.click(screen.getAllByTestId("area-button")[0] ?? document.body);
    expect(screen.getByTestId("left-column").dataset.open).toBe("true");
    expect(areas()[0]).toEqual(["threads", "true"]);
    act(() => host.window.set(SELECTED_THREAD, "t2"));
    expect(screen.getByTestId("left-column").dataset.open).toBeUndefined();
    expect(screen.getByTestId("view").dataset.area).toBe("chat");
    expect(areas()[1]).toEqual(["chat", "true"]);
  });

  // spec: UI-1063, UI-1064, UI-204
  test("on a phone the threads area nests child threads; a toggle keeps the area open, picking a child opens its chat", async () => {
    const { client, flush, host, user } = setup();
    for (const child of [
      thread("c1", "scout", "w1", { parentThreadId: "t1", depth: 1, readOnly: true }),
      thread("g1", "deeper", "w1", { parentThreadId: "c1", depth: 2, readOnly: true }),
    ]) {
      client.indexEvents({ kind: "thread_upserted", thread: child });
    }
    flush();
    const app = screen.getByTestId("app");
    resize(app, 390);
    const area = screen.getAllByTestId("area-button").find((button) => button.dataset.area === "threads");
    await user.click(area ?? document.body);
    const column = screen.getByTestId("left-column");
    expect(column.dataset.open).toBe("true");
    const listed = () =>
      within(column)
        .getAllByTestId("thread-row")
        .filter((row) => row.closest("[hidden]") === null)
        .map((row) => [row.dataset.threadId, row.closest<HTMLElement>(".omfp-thread")?.dataset.depth ?? "0"]);
    expect(listed()).toEqual([
      ["t1", "0"],
      ["c1", "1"],
      ["g1", "2"],
      ["t2", "0"],
    ]);
    const [toggle] = within(column).getAllByTestId("thread-children-toggle");
    await user.click(toggle ?? document.body);
    expect(listed().map(([id]) => id)).toEqual(["t1", "t2"]);
    // A toggle is no pick: the area stays open on the column.
    expect(column.dataset.open).toBe("true");
    await user.click(toggle ?? document.body);
    const grand = within(column)
      .getAllByTestId("thread-row")
      .find((row) => row.dataset.threadId === "g1");
    await user.click(grand ?? document.body);
    expect(host.window.get(SELECTED_THREAD)).toBe("g1");
    expect(column.dataset.open).toBeUndefined();
    expect(screen.getByTestId("view").dataset.area).toBe("chat");
  });

  // spec: UI-1070, UI-1072, UI-204
  test("on a phone a thread's background command is a row of the threads area; a press opens its job and the chat", async () => {
    const { client, flush, host, user } = setup();
    act(() => host.window.set(SELECTED_THREAD, "t1"));
    const agentJobs = [{ jobId: "j1", command: "bun test --watch", state: "running" as const, exitCode: null }];
    client.indexEvents({ kind: "thread_upserted", thread: thread("t1", "checkout", "w1", { agentJobs }) });
    flush();
    const app = screen.getByTestId("app");
    resize(app, 390);
    const area = screen.getAllByTestId("area-button").find((button) => button.dataset.area === "threads");
    await user.click(area ?? document.body);
    const column = screen.getByTestId("left-column");
    expect(column.dataset.open).toBe("true");
    const job = within(column).getByTestId("agent-job");
    expect([job.dataset.threadId, job.dataset.depth]).toEqual(["t1", "1"]);
    const open = within(job).getByTestId("agent-job-open");
    expect(open.getAttribute("title")).toBe("bun test --watch");
    await user.click(open);
    expect(host.window.get(OPEN_BACKGROUND_JOB)).toMatchObject({ threadId: "t1", jobId: "j1" });
    // Its thread was selected already: the reveal closes the area, back on the chat.
    expect(host.window.get(SELECTED_THREAD)).toBe("t1");
    expect(column.dataset.open).toBeUndefined();
    expect(screen.getByTestId("view").dataset.area).toBe("chat");
  });

  // spec: UI-419
  test("on a phone the mode line takes the header's place: the state as its mark, then the thread's ⋯", () => {
    const { host } = setup();
    const app = screen.getByTestId("app");
    act(() => host.window.set(SELECTED_THREAD, "t1"));
    const state = () => within(screen.getByTestId("mode-bar")).getByTestId("mode-thread-state");
    const more = () => within(screen.getByTestId("mode-bar")).queryAllByTestId("header-more").length;
    expect([host.window.get(FRAME_LAYOUT), state().textContent, more()]).toEqual(["wide", "idle", 0]);
    resize(app, 390);
    expect([host.window.get(FRAME_LAYOUT), state().textContent, more()]).toEqual(["mobile", "", 1]);
    expect(within(state()).getByRole("img").getAttribute("aria-label")).toBe("idle");
  });

  // spec: UI-205
  test("on a phone the app is as tall as the visual viewport, following the on-screen keyboard", () => {
    const viewport = Object.assign(new EventTarget(), { height: 800 });
    const original = Object.getOwnPropertyDescriptor(window, "visualViewport");
    Object.defineProperty(window, "visualViewport", { configurable: true, value: viewport });
    try {
      setup();
      const app = screen.getByTestId("app");
      const height = () => document.documentElement.style.getPropertyValue("--vvh");
      expect(height()).toBe("");
      resize(app, 390);
      expect(height()).toBe("800px");
      viewport.height = 450;
      act(() => {
        viewport.dispatchEvent(new Event("resize"));
      });
      expect(height()).toBe("450px");
      resize(app, 900);
      expect(height()).toBe("");
    } finally {
      if (original === undefined) {
        Reflect.deleteProperty(window, "visualViewport");
      } else {
        Object.defineProperty(window, "visualViewport", original);
      }
    }
  });

  // spec: UI-414
  test("a short touch screen (a phone held sideways) is a phone at any width; any touch screen follows the visual viewport", () => {
    const viewport = Object.assign(new EventTarget(), { height: 412 });
    const originalViewport = Object.getOwnPropertyDescriptor(window, "visualViewport");
    const originalMedia = window.matchMedia;
    const system = new SystemScreen();
    Object.defineProperty(window, "visualViewport", { configurable: true, value: viewport });
    window.matchMedia = system.matchMedia;
    try {
      inWorkspace();
      const app = screen.getByTestId("app");
      const height = () => document.documentElement.style.getPropertyValue("--vvh");
      resize(app, 915);
      expect([app.dataset.layout, height()]).toEqual(["narrow", ""]);
      act(() => system.set(COARSE_POINTER, SHORT_TOUCH_SCREEN));
      expect([app.dataset.layout, height()]).toEqual(["mobile", "412px"]);
      expect(screen.getAllByTestId("area-button").length).toBe(3);
      // A tablet: tall enough for the strip, still followed above its keyboard.
      act(() => system.set(COARSE_POINTER));
      expect([app.dataset.layout, height()]).toEqual(["narrow", "412px"]);
      act(() => system.set());
      expect([app.dataset.layout, height()]).toEqual(["narrow", ""]);
    } finally {
      window.matchMedia = originalMedia;
      if (originalViewport === undefined) {
        Reflect.deleteProperty(window, "visualViewport");
      } else {
        Object.defineProperty(window, "visualViewport", originalViewport);
      }
    }
  });

  // spec: UI-1001, UI-1105
  test("the mode line ends with Hide panel, which hides the view's side panel and its splitter, then Show panel", async () => {
    const { host, user } = inWorkspace();
    const toggle = () => screen.getByTestId("side-toggle");
    const state = () => [
      toggle().getAttribute("aria-label"),
      shownWidgets().includes("omfp:canvas"),
      screen.queryAllByTestId("splitter").length,
    ];
    expect(state()).toEqual(["Hide panel", true, 1]);
    await user.click(toggle());
    expect(state()).toEqual(["Show panel", false, 0]);
    expect(host.window.get(SIDE_COLLAPSED)).toEqual(["w1/default"]);
    // Kept mounted while hidden.
    expect(screen.getAllByTestId("widget").filter((widget) => widget.dataset.widget === "omfp:canvas").length).toBe(1);
    await user.click(toggle());
    expect(state()).toEqual(["Hide panel", true, 1]);
    expect(host.window.get(SIDE_COLLAPSED)).toEqual([]);
    // A reveal of a widget the hidden panel holds shows the panel; of another instance of it (UI-1105), it does not.
    await user.click(toggle());
    act(() => host.window.set(REVEAL_WIDGET, { reference: "omfp:canvas", nonce: 1, instance: "elsewhere" }));
    expect(host.window.get(SIDE_COLLAPSED)).toEqual(["w1/default"]);
    act(() => host.window.set(REVEAL_WIDGET, { reference: "omfp:canvas", nonce: 2 }));
    expect(state()).toEqual(["Hide panel", true, 1]);
    // A view without a side panel has no toggle; neither has a phone.
    cleanup();
    inWorkspace({ manifest: { default: "work", views: { work: MANIFEST.views.work } } });
    expect(screen.queryAllByTestId("side-toggle").length).toBe(0);
    cleanup();
    setup();
    resize(screen.getByTestId("app"), 390);
    expect(screen.queryAllByTestId("side-toggle").length).toBe(0);
  });

  // spec: UI-1003
  test("on a phone the mode line shows the current view's title, a button opening the view picker, not the tabs", async () => {
    const { user } = setup();
    expect(screen.queryAllByTestId("mode-view-pick").length).toBe(0);
    resize(screen.getByTestId("app"), 390);
    expect(screen.queryAllByTestId("mode-view").length).toBe(0);
    const pick = screen.getByTestId("mode-view-pick");
    expect([pick.textContent, pick.getAttribute("aria-label")]).toEqual([
      "Default",
      "View: Default. Pick another view",
    ]);
    await user.click(pick);
    expect(screen.getAllByTestId("view-picker-option").map((option) => option.dataset.id)).toEqual(["default"]);
  });
});

describe("focus after a jump", () => {
  // spec: UI-092, UI-286
  test("the jump to the next thread needing attention (`Space a`) hands the focus to its composer", () => {
    const { client, flush, host } = setup();
    client.indexEvents({ kind: "thread_upserted", thread: thread("t2", "flaky", "w1", { needsAttention: true }) });
    flush();
    act(() => {
      host.commands.run("thread.nextAttention");
    });
    expect([host.window.get(SELECTED_THREAD), host.window.get(FOCUS_COMPOSER)]).toEqual(["t2", "t2"]);
  });

  // spec: UI-092, UI-192, UI-286
  test(":notice opens the newest notice's thread with the focus in its composer", () => {
    const { client, flush, host } = setup({ hasFocus: () => true });
    client.indexEvents({ kind: "thread_upserted", thread: thread("t2", "flaky", "w1", { needsAttention: true }) });
    flush();
    act(() => {
      host.commands.run("notice.open");
    });
    expect([host.window.get(SELECTED_THREAD), host.window.get(FOCUS_COMPOSER)]).toEqual(["t2", "t2"]);
  });
});

describe("next and previous thread", () => {
  let restore = () => {};
  beforeEach(() => {
    restore = installResizeObserver();
  });
  afterEach(() => restore());

  // spec: UI-989, UI-990, UI-991
  test("Alt-j / Alt-k walk the column across workspaces from the composer, the column and a folded column", () => {
    const { client, flush, host } = setup({ registry: new Map([...registry, ["omfp:chat", StubComposer]]) });
    client.indexEvents({ kind: "thread_upserted", thread: thread("t3", "deploy", "w2") });
    client.indexEvents({ kind: "thread_upserted", thread: thread("t4", "old", "w2", { archivedAt: 5 }) });
    flush();
    const state = () => [host.window.get(SELECTED_THREAD), host.window.get(FOCUS_COMPOSER)];
    const step = (key: "j" | "k") => {
      act(() => host.window.set(FOCUS_COMPOSER, undefined));
      press(key, { altKey: true, code: key === "j" ? "KeyJ" : "KeyK" });
    };
    select({ host, flush }, "t1");
    // Typing in the composer (insert mode): the new thread's composer takes the focus.
    press("i");
    expect(document.activeElement?.getAttribute("data-testid")).toBe("stub-input");
    step("j");
    expect(state()).toEqual(["t2", "t2"]);
    // Past w1's last thread, w2's first: w2 becomes the current workspace; the archived t4 is skipped.
    step("j");
    expect(state()).toEqual(["t3", "t3"]);
    expect(currentWorkspaceId(host)).toBe("w2");
    step("j");
    expect(state()).toEqual(["t1", "t1"]);
    step("k");
    expect(state()).toEqual(["t3", "t3"]);
    // Normal mode outside the column: the selection moves, the focus stays.
    act(() => (document.activeElement as HTMLElement | null)?.blur());
    step("k");
    expect(state()).toEqual(["t2", undefined]);
    // A collapsed workspace is skipped.
    act(() => host.window.set(COLLAPSED_WORKSPACES, ["w1"]));
    step("j");
    expect(state()).toEqual(["t3", undefined]);
    step("j");
    expect(state()).toEqual(["t3", undefined]);
    act(() => host.window.set(COLLAPSED_WORKSPACES, []));
    // On a row of the column, the focus follows to the new row.
    act(() =>
      screen
        .getAllByTestId("thread-row")
        .find((row) => row.dataset.threadId === "t3")
        ?.focus(),
    );
    step("k");
    expect(state()).toEqual(["t2", undefined]);
    expect(document.activeElement?.closest<HTMLElement>("[data-thread-id]")?.dataset.threadId).toBe("t2");
    // A narrow window with the column folded away: the keys still work.
    resize(screen.getByTestId("app"), 900);
    expect(screen.getByTestId("left-column").dataset.open).toBeUndefined();
    act(() => (document.activeElement as HTMLElement | null)?.blur());
    step("k");
    expect(state()).toEqual(["t1", undefined]);
  });
});
