/** L4: widgets a reveal opens as tabs of the view's `main` slot (UI-373), over a fake client. */

import { afterEach, describe, expect, test } from "bun:test";
import type { ThreadEvent } from "@omfp/core";
import type { ViewsState } from "@omfp/protocol";
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { Frame } from "../../src/frame/frame.tsx";
import {
  type KeyValueStorage,
  type OmfpHost,
  OPEN_FILES,
  openFile,
  REVEAL_WIDGET,
  SELECTED_THREAD,
  useWidget,
  type WidgetComponent,
  widgetTabId,
} from "../../src/sdk/index.ts";
import type { WidgetRegistry } from "../../src/view/resolve.ts";
import { thread, workspace } from "../support/fixtures.ts";
import { ManualTimers, renderWithHost, testHost } from "../support/host.tsx";

afterEach(() => {
  cleanup();
  document.head.innerHTML = "";
});

/** A widget showing the instance it renders as, so the tests see which `useStored` state it keeps. */
function ShownInstance({ name }: { name: string }) {
  return <p data-testid={`stub-${name}`}>{useWidget().instance}</p>;
}

const Instance =
  (name: string): WidgetComponent =>
  () => <ShownInstance name={name} />;

const STUBS: WidgetRegistry = new Map<string, WidgetComponent>([
  ["omfp:header", () => <p>header</p>],
  ["omfp:chat", () => <p data-testid="stub-chat">chat</p>],
  ["omfp:workspace", Instance("workspace")],
  ["omfp:changes", () => <p>changes</p>],
  ["omfp:background", Instance("background")],
  ["omfp:activity", Instance("activity")],
  ["omfp:todos", Instance("todos")],
  ["omfp:tree", Instance("tree")],
  ["omfp:file", () => <p data-testid="stub-file">file</p>],
]);

/** Keeps the instance it first rendered as: component-local state. */
function FirstInstance() {
  const { instance } = useWidget();
  const [first] = useState(instance);
  return <p data-testid="stub-first">{first}</p>;
}

class MemoryStorage implements KeyValueStorage {
  readonly items = new Map<string, string>();
  getItem(key: string): string | null {
    return this.items.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.items.set(key, value);
  }
}

function setup(
  options: {
    views?: Partial<ViewsState>;
    storage?: MemoryStorage;
    registry?: WidgetRegistry;
    events?: readonly ThreadEvent[];
  } = {},
) {
  const storage = options.storage ?? new MemoryStorage();
  const base = testHost(undefined, {
    importer: () => new Promise<unknown>(() => {}),
    reportTimers: new ManualTimers(),
    storage,
  });
  base.client.answers.set("widgets.report", () => ({}));
  const test = renderWithHost(<Frame registry={options.registry ?? STUBS} now={() => 0} />, base);
  test.client.connected();
  test.client.index({ workspaces: [workspace("w1")], threads: [thread("t1", "one", "w1")] });
  act(() => test.host.window.set(SELECTED_THREAD, "t1"));
  if (options.events !== undefined) {
    test.client.thread("t1", options.events);
  }
  // The daemon always answers the views topic; without a manifest, the built-in view.
  test.client.views("w1", options.views ?? {});
  test.flush();
  return { ...test, storage, user: userEvent.setup() };
}

function reveal(
  test: { host: OmfpHost; flush: () => void },
  reference: string,
  nonce: number,
  instance?: string,
): void {
  act(() =>
    test.host.window.set(REVEAL_WIDGET, instance === undefined ? { reference, nonce } : { reference, nonce, instance }),
  );
  test.flush();
}

/** The tabs of the `main` slot. */
function tabElements(): HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>('[data-slot="main"] [role="tab"]')];
}

function tabs(): string[] {
  return tabElements().map((tab) => tab.textContent ?? "");
}

function selectedTab(): string | undefined {
  return tabElements().find((tab) => tab.getAttribute("aria-selected") === "true")?.textContent ?? undefined;
}

function selectedTabId(): string | undefined {
  return tabElements().find((tab) => tab.getAttribute("aria-selected") === "true")?.dataset.tab;
}

/** The instances of `omfp:activity` shown, not in a hidden tab. */
function shownActivities(): string[] {
  return screen
    .queryAllByTestId("stub-activity")
    .filter((stub) => stub.closest("[hidden]") === null)
    .map((stub) => stub.textContent ?? "");
}

function widgetTab(reference: string): HTMLElement {
  return tabElements().find((tab) => tab.dataset.tab === widgetTabId(reference)) as HTMLElement;
}

describe("revealed widgets as tabs of the main slot", () => {
  // spec: UI-373, UI-274
  test("a widget the view lacks opens as a selected tab after the files; revealing it again selects it", async () => {
    const test = setup();
    act(() => openFile(test.host, "fe/src/lib.rs"));
    reveal(test, "omfp:activity", 1);
    expect(tabs()).toEqual(["Chat", "lib.rs", "Activity"]);
    expect(selectedTab()).toBe("Activity");
    expect(widgetTab("omfp:activity").dataset.testid).toBe("widget-tab");
    // Its instance is its reference: the same `useStored` state as a view node without `instance`.
    expect(within(screen.getByTestId("view")).getByTestId("stub-activity").textContent).toBe("omfp:activity");
    expect(screen.queryAllByTestId("floating-widget").length).toBe(0);
    // The request is done; the tab is window-local, kept in localStorage (its selection per thread and view, UI-372),
    // never written to views.json.
    expect(test.host.window.get(REVEAL_WIDGET)).toBeUndefined();
    expect(JSON.parse(test.storage.getItem("omfp.openFiles") ?? "{}").w1).toMatchObject({
      widgets: [{ reference: "omfp:activity" }],
    });
    expect(JSON.parse(test.storage.getItem("omfp.tabChoices") ?? "{}").threads).toEqual([
      { threadId: "t1", views: { default: { main: widgetTabId("omfp:activity") } } },
    ]);
    expect(test.client.callsTo("views.set")).toEqual([]);

    // A file opened later goes with the files; revealing the widget again selects its one tab.
    act(() => openFile(test.host, "fe/README.md"));
    expect(tabs()).toEqual(["Chat", "lib.rs", "README.md", "Activity"]);
    await test.user.click(tabElements()[0] as HTMLElement);
    expect(selectedTab()).toBe("Chat");
    reveal(test, "omfp:activity", 2);
    expect(tabs()).toEqual(["Chat", "lib.rs", "README.md", "Activity"]);
    expect(selectedTab()).toBe("Activity");

    // Each reveal goes the same way: a widget the view holds (the side tabs' Canvas) is shown in place, no tab;
    // another it lacks opens its tab too.
    reveal(test, "omfp:canvas", 3);
    expect(tabs()).toEqual(["Chat", "lib.rs", "README.md", "Activity"]);
    expect(test.host.window.get(REVEAL_WIDGET)).toBeUndefined();
    reveal(test, "omfp:todos", 4);
    expect(tabs()).toEqual(["Chat", "lib.rs", "README.md", "Activity", "Todos"]);
    expect(selectedTab()).toBe("Todos");
  });

  // spec: UI-373, UI-365, UI-366
  test("a widget tab closes like a file tab: its ×, a middle click, Delete", async () => {
    const test = setup();
    act(() => openFile(test.host, "fe/src/lib.rs"));
    reveal(test, "omfp:activity", 1);
    reveal(test, "omfp:tree", 2);
    reveal(test, "omfp:todos", 3);
    expect(tabs()).toEqual(["Chat", "lib.rs", "Activity", "Tree", "Todos"]);

    // The selected one's own ×: its neighbour is selected.
    expect(screen.getAllByTestId("widget-tab-close").length).toBe(3);
    await test.user.click(within(widgetTab("omfp:todos")).getByTestId("widget-tab-close"));
    expect(tabs()).toEqual(["Chat", "lib.rs", "Activity", "Tree"]);
    expect(selectedTab()).toBe("Tree");
    // A middle click closes the tab under the pointer, without the browser's autoscroll.
    expect(fireEvent.mouseDown(widgetTab("omfp:activity"), { button: 1 })).toBe(false);
    fireEvent(widgetTab("omfp:activity"), new MouseEvent("auxclick", { button: 1, bubbles: true, cancelable: true }));
    expect(tabs()).toEqual(["Chat", "lib.rs", "Tree"]);
    // Delete closes the focused one; the last file is its neighbour.
    act(() => widgetTab("omfp:tree").focus());
    await test.user.keyboard("{Delete}");
    expect(tabs()).toEqual(["Chat", "lib.rs"]);
    expect(selectedTab()).toBe("lib.rs");
    expect(test.host.window.get(OPEN_FILES).w1?.widgets).toEqual([]);
  });

  // spec: UI-373
  test("the open widget tabs and the selected one come back after a reload", () => {
    const storage = new MemoryStorage();
    const first = setup({ storage });
    reveal(first, "omfp:activity", 1);
    expect(selectedTab()).toBe("Activity");
    cleanup();
    setup({ storage });
    expect(tabs()).toEqual(["Chat", "Activity"]);
    expect(selectedTab()).toBe("Activity");
    expect(screen.getByTestId("stub-activity").textContent).toBe("omfp:activity");
  });

  // spec: UI-373, UI-274
  test("a view without a main slot floats the revealed widget as before", () => {
    const test = setup({
      views: { manifest: { default: "plain", views: { plain: { layout: ["row", {}, "omfp:chat", "omfp:changes"] } } } },
    });
    reveal(test, "omfp:activity", 1);
    const panel = screen.getByTestId("floating-widget");
    expect(within(panel).getByTestId("floating-widget-title").textContent).toBe("Activity");
    expect(within(panel).getByTestId("stub-activity").textContent).toBe("omfp:activity");
    expect(test.host.window.get(OPEN_FILES).w1).toBeUndefined();
    expect(tabs()).toEqual([]);
  });
});

describe("revealing one instance of a widget", () => {
  /** A view whose `main` slot holds two instances of one widget, as two `views.mount`s with `place: "main_tab"`. */
  const TWO_INSTANCES: Partial<ViewsState> = {
    manifest: {
      default: "work",
      views: {
        work: {
          layout: [
            "col",
            {},
            "omfp:header",
            [
              "tabs",
              { id: "main" },
              "omfp:chat",
              ["omfp:activity", { instance: "item-1" }],
              ["omfp:activity", { instance: "item-2" }],
            ],
          ],
        },
      },
    },
  };

  // spec: UI-1105, UI-274
  test("a reveal with an instance selects that instance's tab; without one, the first tab of the widget", () => {
    const test = setup({ views: TWO_INSTANCES });
    expect(selectedTab()).toBe("Chat");
    expect(shownActivities()).toEqual([]);
    reveal(test, "omfp:activity", 1, "item-2");
    expect(shownActivities()).toEqual(["item-2"]);
    reveal(test, "omfp:activity", 2, "item-1");
    expect(shownActivities()).toEqual(["item-1"]);
    reveal(test, "omfp:activity", 3, "item-2");
    expect(shownActivities()).toEqual(["item-2"]);
    reveal(test, "omfp:activity", 4);
    expect(shownActivities()).toEqual(["item-1"]);
    // The view held them: no tab opened, nothing floats.
    expect(test.host.window.get(OPEN_FILES).w1).toBeUndefined();
    expect(screen.queryAllByTestId("floating-widget").length).toBe(0);
  });

  // spec: UI-1105, UI-373
  test("an instance the view lacks opens as its own tab, rendered with that instance", () => {
    const test = setup({ views: TWO_INSTANCES });
    reveal(test, "omfp:activity", 1, "item-3");
    expect(tabs()).toEqual(["Chat", "Activity", "Activity", "Activity · item-3"]);
    expect(selectedTabId()).toBe(widgetTabId("omfp:activity", "item-3"));
    expect(shownActivities()).toEqual(["item-3"]);
    expect(test.host.window.get(OPEN_FILES).w1?.widgets).toEqual([{ reference: "omfp:activity", instance: "item-3" }]);
    const shown = screen.getAllByTestId("stub-activity").map((stub) => stub.textContent);
    expect(shown).toEqual(["item-1", "item-2", "item-3"]);
    // Revealing it again selects its one tab.
    reveal(test, "omfp:activity", 2, "item-1");
    reveal(test, "omfp:activity", 3, "item-3");
    expect(tabs()).toEqual(["Chat", "Activity", "Activity", "Activity · item-3"]);
    expect(selectedTabId()).toBe(widgetTabId("omfp:activity", "item-3"));
  });

  // spec: UI-1105, UI-274
  test("a view without a main slot floats the instance, rendered with it", () => {
    const test = setup({
      views: { manifest: { default: "plain", views: { plain: { layout: ["row", {}, "omfp:chat", "omfp:changes"] } } } },
    });
    reveal(test, "omfp:activity", 1, "item-1");
    const panel = screen.getByTestId("floating-widget");
    expect(within(panel).getByTestId("floating-widget-title").textContent).toBe("Activity · item-1");
    expect(within(panel).getByTestId("stub-activity").textContent).toBe("item-1");
  });

  // spec: UI-1105
  test("revealing another instance in the floating panel mounts it anew, without the first one's state", () => {
    const test = setup({
      views: { manifest: { default: "plain", views: { plain: { layout: ["row", {}, "omfp:chat", "omfp:changes"] } } } },
      registry: new Map<string, WidgetComponent>([...STUBS, ["omfp:activity", FirstInstance]]),
    });
    reveal(test, "omfp:activity", 1, "item-1");
    expect(screen.getByTestId("stub-first").textContent).toBe("item-1");
    reveal(test, "omfp:activity", 2, "item-2");
    expect(screen.getByTestId("floating-widget-title").textContent).toBe("Activity · item-2");
    expect(screen.getByTestId("stub-first").textContent).toBe("item-2");
  });
});
