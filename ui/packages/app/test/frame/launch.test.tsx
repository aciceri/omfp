/**
 * L4: a window opened on a workspace's view shows that view first, never the views standing in before it (UI-223); a
 * view's app shows that view alone and offers no app of itself (UI-1008..UI-1010).
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { ViewAppCommand } from "../../src/frame/view-app.tsx";
import { OPEN_FILES } from "../../src/sdk/files.ts";
import { DRAFT_MESSAGE, DRAFT_THREAD, SELECTED_THREAD, type WidgetComponent } from "../../src/sdk/index.ts";
import { HIDDEN_TABS } from "../../src/sdk/keys.ts";
import { applyLaunch, openApp } from "../../src/sdk/launch.ts";
import { followPlace, restorePlace } from "../../src/sdk/place.ts";
import { chosenTabOf, selectTab } from "../../src/sdk/tab-choices.ts";
import { offlineWidgetBase } from "../../src/view/offline-widget.ts";
import type { WidgetRegistry } from "../../src/view/resolve.ts";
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

// spec: UI-1703, UI-1706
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
  expect(screen.getByRole("link", { name: "Back to threads" }).getAttribute("href")).toBe("/");
  expect(screen.getByRole("link", { name: "New thread" }).getAttribute("href")).toBe("/#workspace=w1");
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
  expect(screen.getByRole("alert").textContent).toContain("web");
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

  // spec: UI-1981
  test("a missing offline cached widget waits quietly without showing a widget error until the live widget loads", async () => {
    const storage = localStorage();
    const app = { workspace: "w1", view: "web" };
    const base = "/widgets/test-capability-123456";
    const alias = await offlineWidgetBase(base);
    expect(alias).toBeDefined();
    let failOffline = false;
    const urls: string[] = [];
    const importer = async (url: string) => {
      urls.push(url);
      if (failOffline && url.startsWith(alias as string)) {
        throw new TypeError("Importing a module script failed.");
      }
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
    cleanup();

    urls.length = 0;
    failOffline = true;
    const next = open();
    await waitFor(() => expect(urls).toEqual([`${alias}/w1/module/v1/index.tsx`]));
    await act(async () => {});
    // An offline alias miss is not a broken widget: keep loading quietly, never render a red alert.
    expect(screen.queryAllByTestId("widget-error")).toHaveLength(0);
    expect(screen.getByTestId("widget-loading")).toBeDefined();

    // Once the live daemon confirms the workspace, the live module loads and renders with no error flash.
    connect(next);
    next.client.index({ workspaces: [workspace("w1")] });
    next.client.views("w1", {
      manifest: { views: { web: { layout: "./widgets/module" } } },
      widgets: [{ name: "module", source: "workspace", entry: "index.tsx", version: "v1" }],
    });
    next.flush();
    await screen.findByTestId("stub-module");
    expect(screen.queryAllByTestId("widget-error")).toHaveLength(0);
    expect(urls).toEqual([`${alias}/w1/module/v1/index.tsx`, `${base}/w1/module/v1/index.tsx`]);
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
      expect(screen.getByRole("link", { name: "New thread" }).getAttribute("href")).toBe(`/#workspace=${id}`);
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
      // An ordinary window, for comparison (phone view switching is in the command palette, UI-1985).
      [false, 1400, "web", 1, 0, 1, 0, 1, []],
      [false, 900, "web", 1, 1, 1, 0, 1, []],
      [false, 390, "web", 1, 0, 0, 0, 1, ["threads", "chat"]],
      [true, 1400, "web", 0, 0, 0, 0, 0, []],
      [true, 900, "web", 0, 0, 0, 0, 0, []],
      [true, 390, "web", 0, 0, 0, 0, 0, ["chat"]],
      ["full", 1400, "web", 1, 0, 1, 0, 1, []],
      ["full", 900, "web", 1, 1, 1, 0, 1, []],
      ["full", 390, "web", 1, 0, 0, 0, 1, ["threads", "chat"]],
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
