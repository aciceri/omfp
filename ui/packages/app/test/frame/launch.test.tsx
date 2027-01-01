/**
 * L4: a window opened on a workspace's view shows that view first, never the views standing in before it (UI-223); a
 * view's app shows that view alone and offers no app of itself (UI-1008..UI-1010).
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { ConnectionStatus } from "@omfp/client";
import { INDEX_TOPIC, viewsTopic } from "@omfp/protocol";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { ViewAppCommand } from "../../src/frame/view-app.tsx";
import { threadActions } from "../../src/sdk/actions.ts";
import { chooseFile, FILE_PICKER, type FileTabsState, OPEN_FILES, openFile, useFileTabs } from "../../src/sdk/files.ts";
import { DRAFT_MESSAGE, DRAFT_THREAD, SELECTED_THREAD, type WidgetComponent } from "../../src/sdk/index.ts";
import { HIDDEN_TABS, LEFT_OPEN, MOBILE_AREA, PENDING_TAB, REVEAL_WIDGET, WORKSPACE_APP } from "../../src/sdk/keys.ts";
import { applyLaunch, openApp } from "../../src/sdk/launch.ts";
import { followPlace, restorePlace } from "../../src/sdk/place.ts";
import { chosenTabOf, selectTab } from "../../src/sdk/tab-choices.ts";
import { offlineWidgetBase } from "../../src/view/offline-widget.ts";
import type { WidgetRegistry } from "../../src/view/resolve.ts";
import { SIDE_COLLAPSED } from "../../src/view/side.ts";
import { fileTabId } from "../../src/vm/files.ts";
import { thread, workspace } from "../support/fixtures.ts";
import { Frame } from "../support/flavor-frame.tsx";
import { ManualTimers, renderWithHost, testHost } from "../support/host.tsx";
import { installResizeObserver, resize } from "../support/resize.ts";

let restore = () => {};
beforeEach(() => {
  restore = installResizeObserver();
});
afterEach(() => {
  cleanup();
  restore();
});

const stub =
  (name: string): WidgetComponent =>
  () => <p data-testid={`stub-${name}`}>{name}</p>;

/** What a widget beside the chat reads of w1's file tabs. */
const probed: { files?: FileTabsState } = {};
const FilesProbe = () => {
  probed.files = useFileTabs("w1");
  return null;
};

/** A widget with text not saved anywhere. */
const Draft: WidgetComponent = () => {
  const [text, setText] = useState("");
  return <input data-testid="draft" value={text} onChange={(event) => setText(event.target.value)} />;
};

const registry: WidgetRegistry = new Map<string, WidgetComponent>([
  ["omfp:header", stub("header")],
  ["omfp:chat", stub("chat")],
  ["omfp:workspace", stub("workspace")],
]);

const MANIFEST = {
  default: "chat",
  views: {
    chat: { title: "Chat", layout: ["tabs", { id: "main" }, "omfp:chat"] },
    web: { title: "Web", layout: ["tabs", { id: "main" }, "omfp:header"] },
  },
};

const launching = () => screen.getByTestId("app").dataset.launching !== undefined;
const shownView = () => screen.queryAllByTestId("view").map((view) => view.dataset.view);

describe("a window opened on a workspace's view", () => {
  // spec: UI-223
  test("hides its shell until it shows the view named, then shows it at once", () => {
    const base = testHost(undefined, {
      importer: () => new Promise<unknown>(() => {}),
      reportTimers: new ManualTimers(),
      noticeTimers: new ManualTimers(),
    });
    base.client.answers.set("widgets.report", () => ({}));
    applyLaunch(base.host, { workspace: "w1", view: "web" });
    const test = renderWithHost(<Frame registry={registry} now={() => 0} />, base);
    test.flush();
    expect(launching()).toBe(true);
    test.client.connected();
    test.client.index({ workspaces: [workspace("w1")] });
    test.flush();
    // The draft thread is open, but its workspace's views have not arrived: the built-in view stands in, hidden.
    expect(launching()).toBe(true);
    test.client.views("w1", { manifest: MANIFEST });
    test.flush();
    expect([launching(), ...shownView()]).toEqual([false, "web"]);
    // Once only: switching views later never hides the shell.
    act(() => {
      test.host.commands.run("view.switch", ["chat"]);
    });
    expect([launching(), ...shownView()]).toEqual([false, "chat"]);
  });
});

// spec: UI-1703, UI-1732, UI-1733
test("a standalone app opens only its addressed workspace view without a draft or model login", () => {
  const reportTimers = new ManualTimers();
  const base = testHost(undefined, { reportTimers });
  base.client.answers.set("widgets.report", () => ({}));
  openApp(base.host, { workspace: "w1", view: "web", standalone: true });
  const test = renderWithHost(<Frame registry={registry} />, base);
  test.client.connected();
  test.client.index({ workspaces: [workspace("w1")], models: 0 });
  test.flush();
  expect(launching()).toBe(true);
  test.client.views("w1", { manifest: MANIFEST });
  test.flush();
  expect([launching(), ...shownView()]).toEqual([false, "web"]);
  expect(screen.queryAllByTestId("welcome")).toHaveLength(0);
  reportTimers.run();
  expect(base.client.callsTo("widgets.report").at(-1)?.params).toMatchObject({
    workspaceId: "w1",
    window: { activeView: "web", threadId: null, context: "workspace" },
  });
  expect(base.host.window.get(DRAFT_THREAD)).toBeUndefined();
  expect(base.host.window.get(SELECTED_THREAD)).toBeUndefined();
  expect(screen.queryAllByRole("link")).toHaveLength(0);
  act(() => {
    base.host.commands.run("thread.new");
    base.host.commands.run("view.switch", ["chat"]);
  });
  expect(base.host.window.get(DRAFT_THREAD)).toBeUndefined();
  expect(shownView()).toEqual(["web"]);

  test.client.views("w1", { manifest: { views: { chat: MANIFEST.views.chat } } });
  test.flush();
  expect(shownView()).toEqual([]);
  expect(screen.getByRole("link", { name: "Back to threads" }).getAttribute("href")).toBe("/");
  expect(screen.getByRole("link", { name: "New thread" }).getAttribute("href")).toBe("/#workspace=w1");
  expect(screen.getByRole("alert").textContent).toContain("web");
});

// spec: UI-1733
test.each<ConnectionStatus>([
  { kind: "version_mismatch", supported: [], message: "too old" },
  { kind: "reconnecting", attempt: 1, retryInMs: 1000, error: "503" },
])("a standalone app offers the exit while $kind before its view shows, not after", (status) => {
  const base = testHost();
  openApp(base.host, { workspace: "w1", view: "web", standalone: true });
  const test = renderWithHost(<Frame registry={registry} />, base);
  test.flush();
  expect(screen.queryAllByRole("link")).toHaveLength(0);
  act(() => test.client.model.setConnection(status));
  test.client.notify();
  test.flush();
  expect(screen.getByRole("link", { name: "Back to threads" }).getAttribute("href")).toBe("/");
  test.client.connected();
  test.client.index({ workspaces: [workspace("w1")] });
  test.client.views("w1", { manifest: MANIFEST });
  test.flush();
  expect(shownView()).toEqual(["web"]);
  expect(screen.queryAllByRole("link")).toHaveLength(0);
});

// spec: UI-1733
test.each(["index", "views"])("a standalone app shows why its %s subscription failed, with the exit", (failed) => {
  const base = testHost();
  openApp(base.host, { workspace: "w1", view: "web", standalone: true });
  const test = renderWithHost(<Frame registry={registry} />, base);
  test.client.connected();
  if (failed === "views") test.client.index({ workspaces: [workspace("w1")] });
  test.flush();
  expect(screen.queryAllByRole("link")).toHaveLength(0);
  test.client.failTopic(failed === "views" ? viewsTopic("w1") : INDEX_TOPIC, {
    code: "internal",
    message: "the host crashed",
  });
  test.flush();
  expect(screen.getByRole("alert").textContent).toContain("the host crashed");
  expect(screen.getByRole("link", { name: "Back to threads" }).getAttribute("href")).toBe("/");
});

// spec: UI-1733
test("a cached standalone view shows the exit once its views are refused, not while reconnecting", () => {
  const items = new Map<string, string>();
  const storage = {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
  };
  const app = { workspace: "w1", view: "web", standalone: true as const };
  const first = testHost(undefined, { storage, browserStartup: { app } });
  openApp(first.host, app);
  renderWithHost(<Frame registry={registry} />, first);
  first.client.connected();
  first.client.index({ workspaces: [workspace("w1")] });
  first.client.views("w1", { manifest: MANIFEST });
  first.flush();
  cleanup();

  const next = testHost(undefined, { storage, browserStartup: { app } });
  openApp(next.host, app);
  const test = renderWithHost(<Frame registry={registry} />, next);
  act(() => test.client.model.setConnection({ kind: "reconnecting", attempt: 1, retryInMs: 1000, error: "closed" }));
  test.client.notify();
  test.flush();
  expect([shownView(), screen.queryAllByRole("link").length]).toEqual([["web"], 0]);
  test.client.connected();
  test.client.index({ workspaces: [workspace("w1")] });
  test.client.failTopic(viewsTopic("w1"), { code: "internal", message: "the host crashed" });
  test.flush();
  expect(screen.getByRole("alert").textContent).toContain("the host crashed");
  expect(screen.getAllByRole("link").map((link) => link.getAttribute("href"))).toEqual(["/", "/#workspace=w1"]);
});

describe("a standalone view without chrome", () => {
  const SIDE = {
    default: "web",
    views: {
      web: {
        title: "Web",
        layout: ["row", {}, ["tabs", { id: "main" }, "omfp:chat"], ["tabs", { id: "side" }, "omfp:workspace"]],
      },
    },
  };

  function open(width: number, manifest: unknown = MANIFEST) {
    const base = testHost();
    openApp(base.host, { workspace: "w1", view: "web", standalone: true });
    base.host.window.set(SIDE_COLLAPSED, ["w1/web"]);
    const test = renderWithHost(<Frame registry={registry} />, base);
    test.client.connected();
    test.client.index({ workspaces: [workspace("w1")] });
    test.client.views("w1", { manifest });
    test.flush();
    resize(screen.getByTestId("app"), width);
    return test;
  }

  // spec: UI-1732
  test.each([1400, 900, 390])("at %d px shows only the view, and the : line only while it is open", (width) => {
    const test = open(width);
    expect(shownView()).toEqual(["web"]);
    for (const id of ["mode-bar", "area-bar", "area-button", "left-column", "left-strip"]) {
      expect(screen.queryAllByTestId(id)).toHaveLength(0);
    }
    expect(screen.queryAllByRole("navigation")).toHaveLength(0);
    act(() => test.host.notices.notify({ title: "CI", body: "green" }));
    expect(screen.queryAllByTestId("mode-notice")).toHaveLength(0);
    // Empty, the overlay has no height.
    const line = screen.getByTestId("standalone-line");
    expect(line.childNodes.length).toBe(0);
    act(() => {
      test.host.commands.run("cmdline.open");
    });
    expect(line.contains(screen.getByTestId("command-line-input"))).toBe(true);
    fireEvent.keyDown(screen.getByTestId("command-line-input"), { key: "Escape" });
    expect(line.childNodes.length).toBe(0);
  });

  // spec: UI-1732
  test("keeps a side panel in reach: shown although collapsed elsewhere, a tab on a phone", () => {
    const wide = open(1400, SIDE);
    expect(screen.getByTestId("stub-workspace").closest("[hidden]") === null).toBe(true);
    act(() => wide.host.window.set(REVEAL_WIDGET, { reference: "omfp:workspace", workspaceId: "w1", nonce: 1 }));
    expect(wide.host.window.get(SIDE_COLLAPSED)).toEqual(["w1/web"]);
    cleanup();
    open(390, SIDE);
    expect(screen.queryAllByTestId("area-bar")).toHaveLength(0);
    const shown = (stub: string) => screen.getByTestId(stub).closest("[hidden], [inert]") === null;
    expect(screen.getAllByTestId("cell-tab")).toHaveLength(2);
    expect([shown("stub-chat"), shown("stub-workspace")]).toEqual([true, false]);
    fireEvent.click(screen.getAllByTestId("cell-tab")[1] as HTMLElement);
    expect([shown("stub-chat"), shown("stub-workspace")]).toEqual([false, true]);
  });
});

// spec: UI-1703
test("a standalone app leaves the exit available when its workspace disappears before its views arrive", () => {
  const base = testHost();
  openApp(base.host, { workspace: "w1", view: "web", standalone: true });
  const test = renderWithHost(<Frame registry={registry} />, base);
  test.client.connected();
  test.client.index({ workspaces: [workspace("w1")] });
  test.flush();
  expect(launching()).toBe(true);
  test.client.index({ workspaces: [] });
  test.flush();
  expect(launching()).toBe(false);
  expect(shownView()).toEqual([]);
  expect(screen.getByRole("alert").textContent).toContain("w1");
  expect(screen.getByRole("link", { name: "Back to threads" }).getAttribute("href")).toBe("/");
  expect(screen.queryAllByRole("link", { name: "New thread" })).toHaveLength(0);
  expect(base.host.window.get(DRAFT_THREAD)).toBeUndefined();
});

describe("browser startup layout", () => {
  const localStorage = () => {
    const items = new Map<string, string>();
    return {
      items,
      getItem: (key: string) => items.get(key) ?? null,
      setItem: (key: string, value: string) => void items.set(key, value),
    };
  };

  // spec: UI-1602
  test("restores a last draft, first renders cached layout, and keeps text typed before the live index", () => {
    const storage = localStorage();
    const first = testHost(undefined, { storage, browserStartup: {} });
    applyLaunch(first.host, { workspace: "w1", view: "web" });
    followPlace(first.host);
    const manifest = {
      ...MANIFEST,
      views: {
        ...MANIFEST.views,
        web: { title: "Web", layout: ["col", {}, "omfp:chat", ["omfp:workspace", { token: "opaque widget prop" }]] },
      },
    };
    renderWithHost(<Frame />, first);
    first.client.connected();
    first.client.index({ workspaces: [workspace("w1")], threads: [thread("t1", "private thread title", "w1")] });
    first.client.views("w1", { manifest, stored: { widget: { key: "private widget value" } } });
    first.flush();
    cleanup();
    expect([...storage.items.values()].join(" ")).not.toContain("private widget value");
    expect([...storage.items.values()].join(" ")).not.toContain("opaque widget prop");
    expect([...storage.items.values()].join(" ")).not.toContain("private thread title");

    const next = testHost(undefined, { storage, browserStartup: {} });
    restorePlace(next.host);
    renderWithHost(<Frame />, next);
    expect([launching(), ...shownView()]).toEqual([false, "web"]);
    const input = screen.getByRole<HTMLTextAreaElement>("textbox");
    fireEvent.change(input, { target: { value: "typed offline" } });
    expect(screen.getByTestId<HTMLButtonElement>("send").disabled).toBe(true);
    fireEvent.submit(screen.getByTestId("composer"));
    expect(next.client.callsTo("threads.create")).toHaveLength(0);
    next.client.connected();
    next.flush();
    expect([launching(), ...shownView()]).toEqual([false, "web"]);
    expect(screen.getByTestId<HTMLButtonElement>("send").disabled).toBe(true);
    next.client.index({ workspaces: [workspace("w1")] });
    next.flush();
    expect([launching(), ...shownView()]).toEqual([false, "web"]);
    next.client.views("w1", { manifest });
    next.flush();
    expect(next.host.window.get(DRAFT_MESSAGE).text).toBe("typed offline");
    expect(screen.getByRole<HTMLTextAreaElement>("textbox").value).toBe("typed offline");
    expect(screen.getByTestId<HTMLButtonElement>("send").disabled).toBe(false);
  });

  // spec: UI-1602
  test("an explicit workspace launch seeds its prompt only once and a cached thread needs no summary", () => {
    const storage = localStorage();
    const first = testHost(undefined, { storage, browserStartup: {} });
    applyLaunch(first.host, { thread: "t1", view: "web" });
    renderWithHost(<Frame registry={registry} />, first);
    first.client.connected();
    first.client.index({ workspaces: [workspace("w1")], threads: [thread("t1", "private thread title", "w1")] });
    first.client.views("w1", { manifest: MANIFEST });
    first.flush();
    cleanup();

    const selected = testHost(undefined, { storage, browserStartup: {} });
    applyLaunch(selected.host, { thread: "t1" });
    renderWithHost(<Frame registry={registry} />, selected);
    expect([launching(), ...shownView()]).toEqual([false, "web"]);
    expect(selected.host.frames.getSnapshot().index.threads.size).toBe(0);
    cleanup();

    const explicit = testHost(undefined, { storage, browserStartup: {} });
    applyLaunch(explicit.host, { workspace: "/work/w1/", view: "web", prompt: "seed" });
    renderWithHost(<Frame registry={registry} />, explicit);
    expect([launching(), ...shownView()]).toEqual([false, "web"]);
    expect(explicit.host.window.get(DRAFT_MESSAGE).text).toBe("seed");
    act(() => explicit.host.window.set(DRAFT_MESSAGE, (draft) => ({ ...draft, text: "edited seed" })));
    explicit.client.connected();
    explicit.client.index({ workspaces: [workspace("w1")] });
    explicit.flush();
    expect(explicit.host.window.get(DRAFT_MESSAGE).text).toBe("edited seed");
  });

  // spec: UI-1603
  test("a typed offline draft is not silently moved when the workspace name is reused", () => {
    const storage = localStorage();
    const original = { ...workspace("w1"), name: "example" };
    const first = testHost(undefined, { storage, browserStartup: {} });
    applyLaunch(first.host, { workspace: original.name });
    renderWithHost(<Frame registry={registry} />, first);
    first.client.connected();
    first.client.index({ workspaces: [original] });
    first.client.views("w1", { manifest: MANIFEST });
    first.flush();
    cleanup();

    for (const originalExists of [true, false]) {
      const next = testHost(undefined, { storage, browserStartup: {} });
      applyLaunch(next.host, { workspace: original.name });
      renderWithHost(<Frame />, next);
      fireEvent.change(screen.getByRole<HTMLTextAreaElement>("textbox"), {
        target: { value: "for the original workspace" },
      });
      next.client.connected();
      const replacement = { ...workspace("w2"), name: original.name };
      next.client.index({
        workspaces: originalExists ? [{ ...original, name: "renamed" }, replacement] : [replacement],
      });
      next.flush();
      expect(next.host.window.get(DRAFT_THREAD)?.workspaceId).toBe("w1");
      expect(screen.getByRole<HTMLTextAreaElement>("textbox").value).toBe("for the original workspace");
      expect(screen.getByTestId<HTMLButtonElement>("send").disabled).toBe(!originalExists);
      expect(screen.getByText(/unsent draft kept its original destination/).textContent).toContain(original.name);
      if (!originalExists) {
        fireEvent.submit(screen.getByTestId("composer"));
        expect(next.client.callsTo("threads.create")).toHaveLength(0);
      }
      cleanup();
    }
  });

  // spec: UI-1601, UI-1602
  test("loads the cached widget by alias until the live workspace confirms it", async () => {
    const storage = localStorage();
    const app = { workspace: "w1", view: "web" };
    const base = "/widgets/test-capability-123456";
    const alias = await offlineWidgetBase(base);
    expect(alias).toBeDefined();
    const urls: string[] = [];
    const importer = async (url: string) => {
      urls.push(url);
      return { default: stub("module") };
    };
    const open = () => {
      const test = testHost(undefined, { storage, browserStartup: { app }, importer });
      openApp(test.host, app);
      renderWithHost(<Frame registry={registry} />, test);
      return test;
    };
    const connect = (test: ReturnType<typeof open>) => {
      test.client.connected();
      const status = test.client.model.connection;
      if (status.kind !== "connected") throw new Error("Expected hello");
      test.client.model.setConnection({ ...status, hello: { ...status.hello, widgetBase: base } });
      test.flush();
    };
    const first = open();
    connect(first);
    first.client.index({ workspaces: [workspace("w1")] });
    first.client.views("w1", {
      manifest: { views: { web: { layout: "./widgets/module" } } },
      widgets: [{ name: "module", source: "workspace", entry: "index.tsx", version: "v1" }],
    });
    first.flush();
    await waitFor(() => expect([...storage.items.values()].join(" ")).toContain(alias as string));
    expect([...storage.items.values()].join(" ")).not.toContain(base);
    cleanup();

    urls.length = 0;
    const next = open();
    await screen.findByTestId("stub-module");
    expect(urls).toEqual([`${alias}/w1/module/v1/index.tsx`]);
    connect(next);
    expect(urls).toEqual([`${alias}/w1/module/v1/index.tsx`]);
    next.client.index({ workspaces: [workspace("w1")] });
    next.flush();
    expect(urls).toEqual([`${alias}/w1/module/v1/index.tsx`]);
    const manifest = { views: { web: { layout: "./widgets/module" } } };
    next.client.views("w1", { manifest, widgets: [] });
    next.flush();
    expect(screen.queryAllByTestId("stub-module")).toHaveLength(0);
    expect(urls).toEqual([`${alias}/w1/module/v1/index.tsx`]);
    next.client.views("w1", {
      manifest,
      widgets: [{ name: "module", source: "workspace", entry: "index.tsx", version: "v2" }],
    });
    next.flush();
    await waitFor(() => expect(urls).toEqual([`${alias}/w1/module/v1/index.tsx`, `${base}/w1/module/v2/index.tsx`]));
  });

  // spec: UI-1703
  test("a standalone app resolves a reused workspace name and remembers its new id on reload", () => {
    const storage = localStorage();
    const app = { workspace: "Home", view: "web", standalone: true as const };
    for (const [id, cached] of [
      ["old", undefined],
      ["new", "old"],
      ["new", "new"],
    ] as const) {
      const test = testHost(undefined, { storage, browserStartup: { app } });
      expect(test.host.launchCache?.workspace("Home")).toBe(cached);
      openApp(test.host, app);
      renderWithHost(<Frame registry={registry} />, test);
      test.client.connected();
      test.client.index({ workspaces: [{ ...workspace(id), name: "Home" }] });
      test.client.views(id, { manifest: MANIFEST });
      test.flush();
      expect(shownView()).toEqual(["web"]);
      expect(test.host.window.get(WORKSPACE_APP)?.workspaceId).toBe(id);
      expect(test.host.window.get(DRAFT_THREAD)).toBeUndefined();
      cleanup();
    }
  });

  // spec: UI-1704
  test.each(["browser", "desktop"] as const)(
    "a standalone app on %s reloads tabs without changing the root",
    (mode) => {
      const storage = localStorage();
      const root = {
        "omfp.lastPlace": '{"thread":"t1"}',
        "omfp.viewChoices": '{"threads":[{"threadId":"t1","viewId":"chat"}]}',
        "omfp.tabChoices": '{"threads":[],"drafts":{}}',
        "omfp.hiddenTabs": "{}",
        "omfp.openFiles": "{}",
      };
      for (const [key, value] of Object.entries(root)) storage.setItem(key, value);
      const app = { workspace: "w1", view: "web", standalone: true as const };
      const hidden = {
        "w1/web": [{ keys: ["header"], title: "Header", widgets: ["omfp:header"], node: "omfp:header" }],
      };
      const files = { w1: { tabs: [{ path: "notes.md", seq: 0 }], widgets: [] } };
      for (const fresh of [true, false]) {
        const base = testHost(
          undefined,
          mode === "browser" ? { storage, browserStartup: { app } } : { storage, standaloneApp: app },
        );
        openApp(base.host, app);
        renderWithHost(<Frame registry={registry} />, base);
        base.client.connected();
        base.client.index({ workspaces: [workspace("w1")] });
        base.client.views("w1", { manifest: MANIFEST });
        base.flush();
        expect(shownView()).toEqual(["web"]);
        expect(chosenTabOf(base.host, "web", "main")).toBe(fresh ? undefined : "saved-tab");
        expect(base.host.window.get(HIDDEN_TABS)).toEqual(fresh ? {} : hidden);
        expect(base.host.window.get(OPEN_FILES)).toEqual(fresh ? {} : files);
        if (fresh) {
          act(() => {
            selectTab(base.host, "web", "main", "saved-tab");
            base.host.window.set(HIDDEN_TABS, hidden);
            base.host.window.set(OPEN_FILES, files);
          });
        }
        expect(base.host.window.get(DRAFT_THREAD)).toBeUndefined();
        cleanup();
      }
      for (const [key, value] of Object.entries(root)) expect(storage.getItem(key)).toBe(value);
    },
  );

  // spec: UI-1603
  test("two view apps reopen their own cached layouts without replacing the root's last place", () => {
    const storage = localStorage();
    storage.setItem("omfp.lastPlace", '{"workspace":"root"}');
    storage.setItem("omfp.viewChoices", '{"threads":[],"draft":"root-view"}');
    const routes = [
      { workspace: "one", view: "web" },
      { workspace: "two", view: "chat", full: true as const },
    ];
    for (const app of routes) {
      const first = testHost(undefined, { storage, browserStartup: { app } });
      openApp(first.host, app);
      renderWithHost(<Frame registry={registry} />, first);
      first.client.connected();
      first.client.index({ workspaces: [workspace(app.workspace)] });
      first.client.views(app.workspace, { manifest: MANIFEST });
      first.flush();
      cleanup();
    }
    for (const app of routes) {
      const next = testHost(undefined, { storage, browserStartup: { app } });
      openApp(next.host, app);
      renderWithHost(<Frame registry={registry} />, next);
      expect([launching(), ...shownView()]).toEqual([false, app.view]);
      expect(screen.queryAllByTestId("left-column").length).toBe(app.full ? 1 : 0);
      cleanup();
    }
    expect(storage.getItem("omfp.lastPlace")).toBe('{"workspace":"root"}');
    expect(storage.getItem("omfp.viewChoices")).toBe('{"threads":[],"draft":"root-view"}');
  });
});

describe("a view's app", () => {
  /**
   * A window opened as the app of `w1`'s view `web` (`full`: its full app; `false`: on that view as usual) at `width`
   * px.
   */
  function open(app: boolean | "full", width: number) {
    const base = testHost(undefined, {
      importer: () => new Promise<unknown>(() => {}),
      reportTimers: new ManualTimers(),
      noticeTimers: new ManualTimers(),
    });
    base.client.answers.set("widgets.report", () => ({}));
    if (app === false) {
      applyLaunch(base.host, { workspace: "w1", view: "web" });
    } else {
      openApp(
        base.host,
        app === "full" ? { workspace: "w1", view: "web", full: true } : { workspace: "w1", view: "web" },
      );
    }
    const test = renderWithHost(<Frame registry={registry} now={() => 0} />, base);
    test.client.connected();
    test.client.index({ workspaces: [workspace("w1")], threads: [thread("t1", "One", "w1")] });
    test.client.views("w1", { manifest: MANIFEST });
    test.flush();
    resize(screen.getByTestId("app"), width);
    return test;
  }

  const chrome = () =>
    ["left-column", "left-strip", "mode-views", "mode-view-pick", "mode-thread-title"].map(
      (id) => screen.queryAllByTestId(id).length,
    );
  const areas = () => screen.queryAllByTestId("area-button").map((button) => button.dataset.area);

  // spec: UI-1008, UI-1009, UI-1021
  test("opens on its view alone, wide, narrow or on a phone: no threads, no view tabs; a full app keeps them", () => {
    const seen: unknown[] = [];
    for (const app of [false, true, "full"] as const) {
      for (const width of [1400, 900, 390]) {
        const test = open(app, width);
        const shown = shownView();
        // A thread selected later (`:next`, a notice) shows no thread in the app's mode line either.
        act(() => test.host.window.set(SELECTED_THREAD, "t1"));
        seen.push([app, width, ...shown, ...chrome(), areas()]);
        cleanup();
      }
    }
    expect(seen).toEqual([
      // An ordinary window, for comparison.
      [false, 1400, "web", 1, 0, 1, 0, 1, []],
      [false, 900, "web", 1, 1, 1, 0, 1, []],
      [false, 390, "web", 1, 0, 0, 1, 1, ["threads", "chat"]],
      [true, 1400, "web", 0, 0, 0, 0, 0, []],
      [true, 900, "web", 0, 0, 0, 0, 0, []],
      [true, 390, "web", 0, 0, 0, 0, 0, ["chat"]],
      ["full", 1400, "web", 1, 0, 1, 0, 1, []],
      ["full", 900, "web", 1, 1, 1, 0, 1, []],
      ["full", 390, "web", 1, 0, 0, 1, 1, ["threads", "chat"]],
    ]);
  });

  // spec: UI-1010, UI-1021, UI-1703
  test("app commands take an ordinary window to its view's apps, named after the view; an app offers none", () => {
    const paths: string[] = [];
    const run = (app: boolean | "full", command: string) => {
      const base = testHost();
      if (app === false) {
        applyLaunch(base.host, { workspace: "w1", view: "web" });
      } else {
        openApp(
          base.host,
          app === "full" ? { workspace: "w1", view: "web", full: true } : { workspace: "w1", view: "web" },
        );
      }
      const test = renderWithHost(
        <ViewAppCommand view={{ id: "web", title: "Web pages" }} navigate={(path) => paths.push(path)} />,
        base,
      );
      test.client.connected();
      test.client.index({ workspaces: [workspace("w1")] });
      test.flush();
      const ran = test.host.commands.run(command);
      cleanup();
      return ran;
    };
    const ran = (["app", "app-full", "app-standalone"] as const).flatMap((command) =>
      ([false, true, "full"] as const).map((app) => run(app, command)),
    );
    expect([ran, paths]).toEqual([
      [true, false, false, true, false, false, true, false, false],
      ["/app/w1/web?name=Web+pages", "/app/w1/web?name=Web+pages&full=1", "/app/w1/web?name=Web+pages&standalone=1"],
    ]);
  });
});

// spec: UI-1734
test("a phone without a bottom bar shows a row's cells as tabs; opening a thread returns to the chat's", () => {
  const base = testHost();
  const test = renderWithHost(<Frame registry={registry} />, base);
  test.client.connected();
  test.client.flavor = false;
  test.client.index({
    workspaces: [workspace("w1")],
    threads: [thread("t1", "One", "w1"), thread("t2", "Two", "w1")],
  });
  act(() => test.host.window.set(SELECTED_THREAD, "t1"));
  test.client.views("w1", {
    manifest: {
      default: "work",
      views: {
        work: { title: "Work", layout: ["row", {}, "omfp:workspace", ["tabs", { id: "main" }, "omfp:chat"]] },
        other: { title: "Other", layout: ["row", {}, "omfp:chat", "omfp:header"] },
      },
    },
  });
  test.flush();
  resize(screen.getByTestId("app"), 390);
  const selected = () =>
    screen
      .getAllByTestId("cell-tab")
      .filter((tab) => tab.getAttribute("aria-selected") === "true")
      .map((tab) => tab.dataset.index);
  expect(screen.queryAllByTestId("area-bar")).toHaveLength(0);
  expect(screen.getAllByTestId("cell-tab")).toHaveLength(2);
  expect(selected()).toEqual(["1"]);
  fireEvent.click(screen.getAllByTestId("cell-tab")[0] as HTMLElement);
  expect(selected()).toEqual(["0"]);
  act(() => test.host.window.set(SELECTED_THREAD, "t2"));
  expect(selected()).toEqual(["1"]);
  // So does following a link to the thread already shown, and opening a file.
  const side = () => fireEvent.click(screen.getAllByTestId("cell-tab")[0] as HTMLElement);
  side();
  expect(selected()).toEqual(["0"]);
  act(() => test.host.window.set(LEFT_OPEN, true));
  act(() => threadActions(test.host).select("t2"));
  expect(selected()).toEqual(["1"]);
  expect(test.host.window.get(LEFT_OPEN)).toBe(false);
  side();
  act(() => openFile(test.host, "a.ts"));
  expect(selected()).toEqual(["1"]);
  // Another workspace's widget floats: this view's tab stays.
  act(() => test.host.window.set(REVEAL_WIDGET, { reference: "omfp:workspace", workspaceId: "w2", nonce: 1 }));
  expect(selected()).toEqual(["1"]);
  act(() => test.host.window.set(REVEAL_WIDGET, { reference: "omfp:workspace", workspaceId: "w1", nonce: 2 }));
  expect(selected()).toEqual(["0"]);
  // Another view opens on its own chat.
  act(() => {
    test.host.commands.run("view.switch", ["other"]);
  });
  expect(shownView()).toEqual(["other"]);
  const other = within(screen.getByTestId("view")).getAllByTestId("cell-tab");
  expect(other.map((tab) => tab.getAttribute("aria-selected"))).toEqual(["true", "false"]);
});

// spec: UI-1734
test("a file opened before the views arrive, or selected by another cell's widget, shows its tab", () => {
  const base = testHost();
  const test = renderWithHost(
    <>
      <Frame registry={registry} />
      <FilesProbe />
    </>,
    base,
  );
  test.client.connected();
  test.client.flavor = false;
  test.client.index({ workspaces: [workspace("w1")], threads: [thread("t1", "One", "w1")] });
  act(() => test.host.window.set(SELECTED_THREAD, "t1"));
  test.flush();
  resize(screen.getByTestId("app"), 390);
  // The view standing in has the id of the one that arrives, so nothing but the opened file returns to the chat's cell.
  act(() => {
    test.host.window.set(MOBILE_AREA, "side");
    test.host.window.set(LEFT_OPEN, true);
    openFile(test.host, "a.ts");
  });
  expect(test.host.window.get(PENDING_TAB)?.tabId).toBe(fileTabId("a.ts"));
  test.client.views("w1", {
    manifest: {
      default: "default",
      views: {
        default: {
          title: "Default",
          layout: [
            "row",
            {},
            ["tabs", { id: "main", title: "Files" }, "omfp:chat"],
            ["tabs", { id: "side", title: "Tools" }, "omfp:workspace"],
          ],
        },
      },
    },
  });
  test.flush();
  const tabs = () => screen.getAllByTestId("cell-tab");
  const selected = () => tabs().map((tab) => tab.getAttribute("aria-selected"));
  expect(tabs().map((tab) => tab.textContent)).toEqual(["Files", "Tools"]);
  expect([selected(), probed.files?.active]).toEqual([["true", "false"], fileTabId("a.ts")]);
  expect(test.host.window.get(LEFT_OPEN)).toBe(false);
  fireEvent.click(tabs()[1] as HTMLElement);
  expect(selected()).toEqual(["false", "true"]);
  act(() => probed.files?.select(fileTabId("a.ts")));
  expect(selected()).toEqual(["true", "false"]);
  // A lookup's only match replaces the tab where it is; a choice in the picker shows it.
  fireEvent.click(tabs()[1] as HTMLElement);
  act(() => chooseFile(test.host, "w1", "a.ts", "lib/a.ts"));
  expect(selected()).toEqual(["false", "true"]);
  act(() => {
    test.host.window.set(FILE_PICKER, { workspaceId: "w1", path: "lib/a.ts", options: {}, candidates: [] });
    chooseFile(test.host, "w1", "lib/a.ts", "src/a.ts");
  });
  expect([selected(), probed.files?.active]).toEqual([["true", "false"], fileTabId("src/a.ts")]);
});

// spec: UI-1734
test("a cell keeps its widget's state as the window becomes a phone and back, and across its tabs", () => {
  const base = testHost();
  openApp(base.host, { workspace: "w1", view: "web", standalone: true });
  const test = renderWithHost(<Frame registry={new Map([...registry, ["omfp:chat", Draft]])} />, base);
  test.client.connected();
  test.client.index({ workspaces: [workspace("w1")] });
  test.client.views("w1", {
    manifest: { default: "web", views: { web: { title: "Web", layout: ["row", {}, "omfp:chat", "omfp:workspace"] } } },
  });
  test.flush();
  const app = screen.getByTestId("app");
  resize(app, 900);
  fireEvent.change(screen.getByTestId("draft"), { target: { value: "unsaved" } });
  const draft = () => screen.getByTestId<HTMLInputElement>("draft").value;
  resize(app, 390);
  expect([screen.getAllByTestId("cell-tab").length, draft()]).toEqual([2, "unsaved"]);
  expect(screen.getAllByRole("tabpanel").map((panel) => panel.tabIndex)).toEqual([0]);
  // No tab names a panel that is not there.
  const controls = screen.getAllByTestId("cell-tab").flatMap((tab) => tab.getAttribute("aria-controls") ?? []);
  expect(controls).toHaveLength(2);
  expect(controls.filter((id) => document.getElementById(id) === null)).toEqual([]);
  fireEvent.click(screen.getAllByTestId("cell-tab")[1] as HTMLElement);
  expect(draft()).toBe("unsaved");
  resize(app, 900);
  expect([screen.queryAllByTestId("cell-tab").length, draft()]).toEqual([0, "unsaved"]);
});
