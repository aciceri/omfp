/**
 * L4: closing a tab the init files declare hides it in this window only (UI-1130), the ways it comes back (UI-1131,
 * UI-1132), reveals selecting every tab around their widget (UI-274), and the mark of a view with live changes
 * (UI-1133), over a fake client.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { ViewsState } from "@omfp/protocol";
import { act, cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useSyncExternalStore } from "react";
import { runRequested } from "../../src/frame/window-requests.tsx";
import {
  RESET_VIEWS,
  REVEAL_WIDGET,
  SELECTED_THREAD,
  SUCCESSES,
  useCommand,
  useWidget,
  type WidgetComponent,
} from "../../src/sdk/index.ts";
import { HIDDEN_TABS } from "../../src/sdk/keys.ts";
import type { WidgetRegistry } from "../../src/view/resolve.ts";
import { SIDE_COLLAPSED } from "../../src/view/side.ts";
import { hiddenIn } from "../../src/vm/hidden-tabs.ts";
import { thread, workspace } from "../support/fixtures.ts";
import { Frame } from "../support/flavor-frame.tsx";
import { ManualTimers, renderWithHost, testHost } from "../support/host.tsx";
import { installResizeObserver, resize } from "../support/resize.ts";

afterEach(() => {
  cleanup();
  document.head.innerHTML = "";
});

const stub =
  (name: string): WidgetComponent =>
  ({ workspaceId }) => <p data-for={typeof workspaceId === "string" ? workspaceId : undefined}>{name}</p>;

/** A widget saying the workspace it is given and the one it belongs to. */
const Garden: WidgetComponent = ({ workspaceId }) => (
  <p data-testid="garden">{`${String(workspaceId)} ${useWidget().workspaceId}`}</p>
);

/** A widget registering `todos.ping`, which counts its runs into `pings`. */
const pings: string[][] = [];
function Todos() {
  useCommand({ id: "todos.ping", title: "Ping", run: (args) => void pings.push([...args]) });
  return <p>todos</p>;
}

/** Whether `omfp:slow` registers `slow.ping` (a widget whose command comes late), with its listeners. */
const gate = { open: false, listeners: new Set<() => void>() };
function openGate() {
  gate.open = true;
  for (const listener of gate.listeners) {
    listener();
  }
}
function subscribeGate(listener: () => void) {
  gate.listeners.add(listener);
  return () => gate.listeners.delete(listener);
}
function SlowCommand() {
  useCommand({ id: "slow.ping", title: "Ping", run: (args) => void pings.push(["slow", ...args]) });
  return null;
}
function Slow() {
  const open = useSyncExternalStore(subscribeGate, () => gate.open);
  return (
    <>
      <p>slow</p>
      {open && <SlowCommand />}
    </>
  );
}

const STUBS: WidgetRegistry = new Map<string, WidgetComponent>([
  ["omfp:header", stub("header")],
  ["omfp:chat", stub("chat")],
  ["omfp:workspace", stub("workspace")],
  ["omfp:changes", stub("changes")],
  ["omfp:activity", stub("activity")],
  ["omfp:todos", Todos],
  ["omfp:slow", Slow],
  ["omfp:file", stub("file")],
]);

const WORK = {
  title: "Work",
  layout: [
    "row",
    { sizes: [3, 1] },
    ["col", {}, "omfp:header", ["tabs", { id: "main" }, "omfp:chat"]],
    ["tabs", { id: "side" }, "omfp:workspace", "omfp:changes", "omfp:todos"],
  ],
};

/** What the init files declare: a view `work` with three side tabs, and a view `other`. */
const DECLARED = { default: "work", views: { work: WORK, other: { title: "Other", layout: "omfp:chat" } } };

/** {@link DECLARED} after a live change added `omfp:activity` to `work`'s side tabs. */
const LIVE = {
  ...DECLARED,
  views: {
    ...DECLARED.views,
    work: { ...WORK, layout: [...WORK.layout.slice(0, 3), [...(WORK.layout[3] as unknown[]), "omfp:activity"]] },
  },
};

/** {@link DECLARED} with `work`'s side tabs `Workspace` and a tabs container of `Changes` and `Todos`. */
const NESTED = {
  ...DECLARED,
  views: {
    ...DECLARED.views,
    work: {
      ...WORK,
      layout: [
        ...WORK.layout.slice(0, 3),
        ["tabs", { id: "side" }, "omfp:workspace", ["tabs", {}, "omfp:changes", "omfp:todos"]],
      ],
    },
  },
};

function setup(
  views: Partial<ViewsState> = { manifest: DECLARED },
  importer: (url: string) => Promise<unknown> = () => new Promise<unknown>(() => {}),
) {
  pings.length = 0;
  gate.open = false;
  const base = testHost(undefined, {
    importer,
    reportTimers: new ManualTimers(),
  });
  base.client.answers.set("widgets.report", () => ({}));
  base.client.answers.set("views.set", () => ({}));
  base.client.answers.set("views.reset", () => ({}));
  const test = renderWithHost(<Frame registry={STUBS} now={() => 0} />, base);
  test.client.connected();
  test.client.index({ workspaces: [workspace("w1")], threads: [thread("t1", "one", "w1")] });
  act(() => test.host.window.set(SELECTED_THREAD, "t1"));
  test.client.views("w1", views);
  test.flush();
  return { ...test, user: userEvent.setup() };
}

function tabElements(): HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>('[data-testid="view"] [role="tab"]')];
}

function tabs(): string[] {
  return tabElements().map((tab) => tab.textContent ?? "");
}

function tab(title: string): HTMLElement {
  return tabElements().find((element) => element.textContent === title) as HTMLElement;
}

function closable(): string[] {
  return tabElements()
    .filter((element) => within(element).queryAllByTestId("layout-tab-close").length > 0)
    .map((element) => element.textContent ?? "");
}

function hidden(test: { host: ReturnType<typeof testHost>["host"] }): string[] {
  return hiddenIn(test.host.window.get(HIDDEN_TABS), "w1/work").map((entry) => entry.title);
}

describe("declared tabs close in this window only", () => {
  // spec: UI-1130
  test("the × hides a declared tab here, writes nothing, and the toast's Undo shows it again", async () => {
    const test = setup();
    expect(closable()).toEqual(["Workspace", "Changes", "Todos"]);
    await test.user.click(within(tab("Changes")).getByTestId("layout-tab-close"));
    expect(tabs()).toEqual(["Workspace", "Todos"]);
    expect(test.client.callsTo("views.set")).toEqual([]);
    expect(hidden(test)).toEqual(["Changes"]);
    await waitFor(() =>
      expect(test.host.window.get(SUCCESSES).map((success) => success.text)).toEqual([
        "Closed Changes in this window; :tabs-restore shows it again",
      ]),
    );
    await test.user.click(screen.getByTestId("success-undo"));
    expect(tabs()).toEqual(["Workspace", "Changes", "Todos"]);
    expect(hidden(test)).toEqual([]);
  });

  // spec: UI-1130
  test("a live tab still closes for every window; the last tab shown stays; a changed declaration shows it", async () => {
    const test = setup({ manifest: LIVE, declared: DECLARED });
    await test.user.click(within(tab("Activity")).getByTestId("layout-tab-close"));
    await waitFor(() => expect(test.client.callsTo("views.set").length).toBe(1));
    expect(test.client.callsTo("views.set")[0]?.params).toEqual({
      workspaceId: "w1",
      manifest: DECLARED,
      expected: LIVE,
    });
    act(() => test.client.viewsEvents("w1", { kind: "views_manifest", manifest: DECLARED }));
    test.flush();
    await test.user.click(within(tab("Workspace")).getByTestId("layout-tab-close"));
    await test.user.click(within(tab("Changes")).getByTestId("layout-tab-close"));
    expect(tabs()).toEqual(["Todos"]);
    expect(closable()).toEqual([]);
    // The init files now declare another `omfp:workspace` node there: it shows, its hidden entry no longer applies.
    const changed = {
      ...DECLARED,
      views: {
        ...DECLARED.views,
        work: {
          ...WORK,
          layout: [
            ...WORK.layout.slice(0, 3),
            ["tabs", { id: "side" }, ["omfp:workspace", { title: "Files" }], "omfp:changes", "omfp:todos"],
          ],
        },
      },
    };
    act(() => test.client.viewsEvents("w1", { kind: "views_manifest", manifest: changed }));
    test.flush();
    expect(tabs()).toEqual(["Files", "Todos"]);
  });
  // spec: UI-1130
  test("a live tab left alone among declared tabs this window closed does not close", async () => {
    const test = setup({ manifest: LIVE, declared: DECLARED });
    for (const title of ["Workspace", "Changes", "Todos"]) {
      await test.user.click(within(tab(title)).getByTestId("layout-tab-close"));
    }
    expect(tabs()).toEqual(["Activity"]);
    expect(closable()).toEqual([]);
    expect(test.client.callsTo("views.set")).toEqual([]);
    // Another window closes that live tab: the first tab this window hid shows again rather than nothing.
    act(() => test.client.viewsEvents("w1", { kind: "views_manifest", manifest: DECLARED }));
    test.flush();
    await waitFor(() => expect(tabs()).toEqual(["Workspace"]));
    expect(hidden(test)).toEqual(["Changes", "Todos"]);
  });
});

describe("hidden tabs come back", () => {
  // spec: UI-1131
  test("the tab bar's restore button lists and shows them; :tabs-restore does the same", async () => {
    const test = setup();
    await test.user.click(within(tab("Changes")).getByTestId("layout-tab-close"));
    await test.user.click(within(tab("Todos")).getByTestId("layout-tab-close"));
    const restore = screen.getByTestId("hidden-tabs-restore");
    expect(restore.getAttribute("aria-label")).toBe("Show the tabs closed in this window again: Changes, Todos");
    expect(restore.textContent).toBe("2");
    await test.user.click(restore);
    expect(tabs()).toEqual(["Workspace", "Changes", "Todos"]);
    expect(screen.queryAllByTestId("hidden-tabs-restore").length).toBe(0);

    await test.user.click(within(tab("Todos")).getByTestId("layout-tab-close"));
    expect(
      test.host.commands
        .list()
        .find((command) => command.id === "view.restoreTabs")
        ?.enabled?.(),
    ).toBe(true);
    await act(() => test.host.commands.run("tabs-restore", []));
    expect(tabs()).toEqual(["Workspace", "Changes", "Todos"]);
    expect(
      test.host.commands
        .list()
        .find((command) => command.id === "view.restoreTabs")
        ?.enabled?.(),
    ).toBe(false);
  });

  // spec: UI-1131
  test(":view-reset shows this window's hidden tabs of the workspace again", async () => {
    const test = setup();
    await test.user.click(within(tab("Changes")).getByTestId("layout-tab-close"));
    act(() => test.host.window.set(RESET_VIEWS, "w1"));
    await test.user.click(within(screen.getByTestId("view-reset-dialog")).getByText("Reset"));
    await waitFor(() => expect(test.client.callsTo("views.reset").length).toBe(1));
    expect(tabs()).toEqual(["Workspace", "Changes", "Todos"]);
  });

  // spec: UI-1132
  test("a reveal of a widget a hidden tab holds shows and selects it", async () => {
    const test = setup();
    await test.user.click(within(tab("Changes")).getByTestId("layout-tab-close"));
    act(() => test.host.window.set(REVEAL_WIDGET, { reference: "omfp:changes", nonce: 1 }));
    test.flush();
    expect(tabs()).toEqual(["Workspace", "Changes", "Todos"]);
    await waitFor(() => expect(tab("Changes").getAttribute("aria-selected")).toBe("true"));
  });

  // spec: UI-1132
  test("a reveal of a widget in a tabs container inside a hidden tab shows the tab and selects the widget's", async () => {
    const nested = {
      ...DECLARED,
      views: {
        ...DECLARED.views,
        work: {
          ...WORK,
          layout: [
            ...WORK.layout.slice(0, 3),
            ["tabs", { id: "side" }, "omfp:workspace", ["tabs", {}, "omfp:changes", "omfp:todos"]],
          ],
        },
      },
    };
    const test = setup({ manifest: nested });
    await test.user.click(within(tab("tabs")).getByTestId("layout-tab-close"));
    expect(hidden(test)).toEqual(["tabs"]);
    act(() => test.host.window.set(REVEAL_WIDGET, { reference: "omfp:todos", nonce: 1 }));
    test.flush();
    expect(hidden(test)).toEqual([]);
    await waitFor(() => expect(tab("tabs").getAttribute("aria-selected")).toBe("true"));
    await waitFor(() => expect(tab("Todos").getAttribute("aria-selected")).toBe("true"));
    expect(test.host.window.get(REVEAL_WIDGET)).toBeUndefined();
  });

  // spec: UI-1132
  test("windows.run of a command of a widget in a tabs container inside a hidden tab shows and selects it", async () => {
    const nested = {
      ...DECLARED,
      views: {
        ...DECLARED.views,
        work: {
          ...WORK,
          layout: [
            ...WORK.layout.slice(0, 3),
            ["tabs", { id: "side" }, "omfp:workspace", ["tabs", {}, "omfp:changes", "omfp:todos"]],
          ],
        },
      },
    };
    const test = setup({ manifest: nested });
    await test.user.click(within(tab("tabs")).getByTestId("layout-tab-close"));
    let answer: unknown;
    await act(async () => {
      answer = await runRequested(test.host, "todos.ping", ["c"], 2000);
    });
    expect(answer).toEqual({ kind: "ran", command: "todos.ping" });
    expect(pings).toEqual([["c"]]);
    expect(hidden(test)).toEqual([]);
    expect(tab("Todos").getAttribute("aria-selected")).toBe("true");
  });

  // spec: UI-1132
  test("a reveal for another workspace shows no hidden tab of this one", async () => {
    const test = setup();
    await test.user.click(within(tab("Changes")).getByTestId("layout-tab-close"));
    act(() => test.host.window.set(REVEAL_WIDGET, { reference: "omfp:changes", nonce: 1, workspaceId: "w2" }));
    test.flush();
    expect(hidden(test)).toEqual(["Changes"]);
    expect(tabs()).toEqual(["Workspace", "Todos"]);
  });

  // spec: UI-1782
  test("a reveal for another workspace selects no tab of this one and leaves its side panel collapsed", () => {
    const test = setup();
    const reveal = (workspaceId: string, nonce: number) =>
      act(() => test.host.window.set(REVEAL_WIDGET, { reference: "omfp:changes", nonce, workspaceId }));
    const before = tab("Changes").getAttribute("aria-selected");
    act(() => test.host.window.set(SIDE_COLLAPSED, ["w1/work"]));
    reveal("w2", 1);
    test.flush();
    expect([before, tab("Changes").getAttribute("aria-selected")]).toEqual(["false", "false"]);
    expect(test.host.window.get(SIDE_COLLAPSED)).toEqual(["w1/work"]);
    expect(screen.getByTestId("floating-widget-title").textContent).toBe("Changes · w2");
    const panel = within(screen.getByTestId("floating-widget"));
    expect(panel.getByText("changes").dataset.for).toBe("w2");
    reveal("w1", 2);
    test.flush();
    expect(tab("Changes").getAttribute("aria-selected")).toBe("true");
    expect(test.host.window.get(SIDE_COLLAPSED)).toEqual([]);
  });

  // spec: UI-1782
  test("a widget only another workspace declares is revealed from there, with that workspace as its own", async () => {
    const urls: string[] = [];
    const test = setup({ manifest: DECLARED }, (url) => {
      urls.push(url);
      return Promise.resolve({ default: Garden });
    });
    test.client.indexEvents({ kind: "workspace_upserted", workspace: workspace("w2") });
    act(() => test.host.window.set(REVEAL_WIDGET, { reference: "garden", nonce: 1, workspaceId: "w2" }));
    test.client.views("w2", {
      widgets: [{ source: "workspace", name: "garden", version: "g1", entry: "index.tsx" }],
    });
    test.flush();
    expect((await screen.findByTestId("garden")).textContent).toBe("w2 w2");
    expect(urls.filter((url) => url.includes("garden"))).toEqual(["/widgets/test/w2/garden/g1/index.tsx"]);
  });

  // spec: UI-1132
  test("windows.run of a command of a hidden tab's widget the layout no longer holds opens nothing", async () => {
    const test = setup();
    await test.user.click(within(tab("Todos")).getByTestId("layout-tab-close"));
    const without = {
      ...DECLARED,
      views: {
        ...DECLARED.views,
        work: {
          ...WORK,
          layout: [...WORK.layout.slice(0, 3), ["tabs", { id: "side" }, "omfp:workspace", "omfp:changes"]],
        },
      },
    };
    act(() => test.client.viewsEvents("w1", { kind: "views_manifest", manifest: without }));
    test.flush();
    expect(hidden(test)).toEqual(["Todos"]);
    expect(await runRequested(test.host, "todos.ping", [], 50)).toMatchObject({ kind: "not_run", reason: "unknown" });
    expect(test.host.window.get(REVEAL_WIDGET)).toBeUndefined();
    expect(pings).toEqual([]);
  });

  // spec: UI-1132
  test("windows.run of a command its widget names shows the hidden tab, then runs it once registered", async () => {
    const test = setup();
    await test.user.click(within(tab("Todos")).getByTestId("layout-tab-close"));
    expect(tabs()).toEqual(["Workspace", "Changes"]);
    // Not a command of a hidden tab's widget: unknown, nothing shown.
    expect(await runRequested(test.host, "changes.nope", [], 50)).toMatchObject({ kind: "not_run", reason: "unknown" });
    expect(tabs()).toEqual(["Workspace", "Changes"]);
    let answer: unknown;
    await act(async () => {
      answer = await runRequested(test.host, "todos.ping", ["a"], 2000);
    });
    expect(answer).toEqual({ kind: "ran", command: "todos.ping" });
    expect(pings).toEqual([["a"]]);
    expect(tabs()).toEqual(["Workspace", "Changes", "Todos"]);
    expect(tab("Todos").getAttribute("aria-selected")).toBe("true");
  });

  // spec: UI-1132
  test("windows.run of a command of a widget in a tab not selected selects the tab, then runs it", async () => {
    const test = setup();
    // `Workspace` is selected: `omfp:todos` is paused, its commands not registered.
    expect(tab("Workspace").getAttribute("aria-selected")).toBe("true");
    expect(test.host.commands.list().some((command) => command.id === "todos.ping")).toBe(false);
    // A widget no tab of the shown view holds: unknown, and nothing opens.
    expect(await runRequested(test.host, "activity.ping", [], 50)).toMatchObject({
      kind: "not_run",
      reason: "unknown",
    });
    expect(tabs()).toEqual(["Workspace", "Changes", "Todos"]);
    expect(tab("Workspace").getAttribute("aria-selected")).toBe("true");
    let answer: unknown;
    await act(async () => {
      answer = await runRequested(test.host, "todos.ping", ["b"], 2000);
    });
    expect(answer).toEqual({ kind: "ran", command: "todos.ping" });
    expect(pings).toEqual([["b"]]);
    expect(tab("Todos").getAttribute("aria-selected")).toBe("true");
  });

  // spec: UI-1132
  test("windows.run of a command of a widget in a tab not selected inside another tab not selected selects both", async () => {
    const test = setup({ manifest: NESTED });
    expect(tab("Workspace").getAttribute("aria-selected")).toBe("true");
    let answer: unknown;
    await act(async () => {
      answer = await runRequested(test.host, "todos.ping", ["d"], 2000);
    });
    expect(answer).toEqual({ kind: "ran", command: "todos.ping" });
    expect(pings).toEqual([["d"]]);
    expect(tab("tabs").getAttribute("aria-selected")).toBe("true");
    expect(tab("Todos").getAttribute("aria-selected")).toBe("true");
  });

  // spec: UI-1132
  test("windows.run gives up as unknown when the shown view changes before the command registers", async () => {
    const both = {
      ...DECLARED,
      views: {
        work: {
          ...WORK,
          layout: [
            ...WORK.layout.slice(0, 3),
            ["tabs", { id: "side" }, "omfp:workspace", ["omfp:slow", { title: "Slow" }]],
          ],
        },
        other: { title: "Other", layout: "omfp:slow" },
      },
    };
    const test = setup({ manifest: both });
    let answer: unknown;
    let running: Promise<unknown> = Promise.resolve();
    act(() => {
      running = runRequested(test.host, "slow.ping", ["e"], 2000).then((result) => {
        answer = result;
      });
    });
    test.flush();
    await waitFor(() => expect(tab("Slow").getAttribute("aria-selected")).toBe("true"));
    // The window switches to a view whose own `omfp:slow` registers the command: it must not run there.
    await act(() => test.host.commands.run("view.switch", ["other"]));
    act(() => openGate());
    await act(() => running);
    expect(answer).toMatchObject({ kind: "not_run", reason: "unknown" });
    expect(pings).toEqual([]);
  });

  // spec: UI-1132
  test("competing windows.run recoveries take turns, so neither pauses the other's widget", async () => {
    const three = {
      ...DECLARED,
      views: {
        ...DECLARED.views,
        work: {
          ...WORK,
          layout: [
            ...WORK.layout.slice(0, 3),
            ["tabs", { id: "side" }, "omfp:workspace", ["omfp:slow", { title: "Slow" }], "omfp:todos"],
          ],
        },
      },
    };
    const test = setup({ manifest: three });
    const answers: unknown[] = [];
    let both: Promise<unknown> = Promise.resolve();
    act(() => {
      both = Promise.all([
        runRequested(test.host, "slow.ping", ["f"], 2000).then((answer) => answers.push(answer)),
        runRequested(test.host, "todos.ping", ["g"], 2000).then((answer) => answers.push(answer)),
      ]);
    });
    test.flush();
    await waitFor(() => expect(tab("Slow").getAttribute("aria-selected")).toBe("true"));
    // `omfp:slow` registers its command late: the second recovery waits for the first rather than select its tab.
    act(() => openGate());
    await act(() => both);
    expect(answers).toEqual([
      { kind: "ran", command: "slow.ping" },
      { kind: "ran", command: "todos.ping" },
    ]);
    expect(pings).toEqual([["slow", "f"], ["g"]]);
    expect(tab("Todos").getAttribute("aria-selected")).toBe("true");
  });

  // spec: UI-1132
  test("a queued recovery gives up when the shown view changed before its turn", async () => {
    const both = {
      ...DECLARED,
      views: {
        work: {
          ...WORK,
          layout: [
            ...WORK.layout.slice(0, 3),
            ["tabs", { id: "side" }, "omfp:workspace", ["omfp:slow", { title: "Slow" }], "omfp:todos"],
          ],
        },
        other: { title: "Other", layout: "omfp:todos" },
      },
    };
    const test = setup({ manifest: both });
    const answers: unknown[] = [];
    let all: Promise<unknown> = Promise.resolve();
    act(() => {
      all = Promise.all([
        runRequested(test.host, "slow.ping", ["i"], 2000).then((answer) => answers.push(answer)),
        runRequested(test.host, "todos.ping", ["j"], 2000).then((answer) => answers.push(answer)),
      ]);
    });
    test.flush();
    await waitFor(() => expect(tab("Slow").getAttribute("aria-selected")).toBe("true"));
    // The other view shows its own `omfp:todos`, registering `todos.ping`: neither request runs there.
    await act(() => test.host.commands.run("view.switch", ["other"]));
    await act(() => all);
    expect(answers).toMatchObject([
      { kind: "not_run", reason: "unknown" },
      { kind: "not_run", reason: "unknown" },
    ]);
    expect(pings).toEqual([]);
  });

  // spec: UI-1132
  test("a queued recovery whose time ran out while it waited for its turn reveals and runs nothing", async () => {
    const three = {
      ...DECLARED,
      views: {
        ...DECLARED.views,
        work: {
          ...WORK,
          layout: [
            ...WORK.layout.slice(0, 3),
            ["tabs", { id: "side" }, "omfp:workspace", ["omfp:slow", { title: "Slow" }], "omfp:todos"],
          ],
        },
      },
    };
    const test = setup({ manifest: three });
    const answers: unknown[] = [];
    let all: Promise<unknown> = Promise.resolve();
    act(() => {
      all = Promise.all([
        runRequested(test.host, "slow.ping", ["k"], 300).then((answer) => answers.push(answer)),
        runRequested(test.host, "todos.ping", ["l"], 100).then((answer) => answers.push(answer)),
      ]);
    });
    await act(() => all);
    expect(answers).toMatchObject([
      { kind: "not_run", reason: "unknown" },
      { kind: "not_run", reason: "unknown" },
    ]);
    expect(pings).toEqual([]);
    expect(tab("Slow").getAttribute("aria-selected")).toBe("true");
  });
});

describe("on a phone", () => {
  let restore = () => {};
  beforeEach(() => {
    restore = installResizeObserver();
  });
  afterEach(() => restore());

  // spec: UI-1132, UI-204
  test("windows.run selects the cell tab and the tab around a widget in a column shown as tabs", async () => {
    const column = {
      ...DECLARED,
      views: {
        ...DECLARED.views,
        work: {
          ...WORK,
          layout: [
            ...WORK.layout.slice(0, 3),
            ["col", {}, "omfp:workspace", ["tabs", { id: "side" }, "omfp:changes", "omfp:todos"]],
          ],
        },
      },
    };
    const test = setup({ manifest: column });
    resize(screen.getByTestId("app"), 390);
    expect(screen.getByTestId("app").dataset.layout).toBe("mobile");
    const cells = () => [...document.querySelectorAll<HTMLElement>('[data-testid="cell-tab"]')];
    expect(cells().find((cell) => cell.getAttribute("aria-selected") === "true")?.dataset.index).toBe("0");
    let answer: unknown;
    await act(async () => {
      answer = await runRequested(test.host, "todos.ping", ["h"], 2000);
    });
    expect(answer).toEqual({ kind: "ran", command: "todos.ping" });
    expect(pings).toEqual([["h"]]);
    expect(cells().find((cell) => cell.getAttribute("aria-selected") === "true")?.dataset.index).toBe("1");
    expect(tab("Todos").getAttribute("aria-selected")).toBe("true");
    expect(test.host.window.get(REVEAL_WIDGET)).toBeUndefined();
  });
});

describe("reveals select every tab around their widget", () => {
  // spec: UI-274
  test("a reveal of a widget in a tab not selected inside another tab not selected selects both", async () => {
    const test = setup({ manifest: NESTED });
    expect(tab("Workspace").getAttribute("aria-selected")).toBe("true");
    act(() => test.host.window.set(REVEAL_WIDGET, { reference: "omfp:todos", nonce: 1 }));
    test.flush();
    await waitFor(() => expect(tab("tabs").getAttribute("aria-selected")).toBe("true"));
    await waitFor(() => expect(tab("Todos").getAttribute("aria-selected")).toBe("true"));
    expect(test.host.window.get(REVEAL_WIDGET)).toBeUndefined();
    // Done: the user's choice inside stays when the outer tab is left and selected again.
    await test.user.click(tab("Changes"));
    await test.user.click(tab("Workspace"));
    await test.user.click(tab("tabs"));
    expect(tab("Changes").getAttribute("aria-selected")).toBe("true");
  });
});

describe("views with live changes", () => {
  // spec: UI-1133
  test("the mode line marks a view live changes made different, with a tooltip naming :view-reset", () => {
    setup({ manifest: LIVE, declared: DECLARED });
    const views = screen.getAllByTestId("mode-view");
    const work = views.find((view) => view.dataset.view === "work") as HTMLElement;
    const other = views.find((view) => view.dataset.view === "other") as HTMLElement;
    expect(work.dataset.live).toBe("true");
    expect(work.getAttribute("title")).toContain(":view-reset goes back to what the init files declare");
    expect(within(work).queryAllByTestId("mode-view-live").length).toBe(1);
    expect(other.dataset.live).toBeUndefined();
    expect(within(other).queryAllByTestId("mode-view-live").length).toBe(0);
  });

  // spec: UI-1133
  test("without live changes no view is marked", () => {
    setup();
    expect(screen.queryAllByTestId("mode-view-live").length).toBe(0);
  });
});
