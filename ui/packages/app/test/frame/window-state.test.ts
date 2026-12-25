/** L1: the window state the window reports for agents (UI-1160, UI-351, PRT-122). */

import { describe, expect, test } from "bun:test";
import {
  DESKTOP_CHANGED,
  desktopWindow,
  documentTitle,
  followDesktopWindow,
  widgetsOf,
  windowReport,
} from "../../src/frame/window-state.ts";
import type { Binding } from "../../src/keymap/keymap.ts";
import type { Command } from "../../src/sdk/index.ts";
import { parseLayout } from "../../src/view/layout.ts";
import { BUILTIN_VIEW, type ResolvedView, type Views } from "../../src/view/views.ts";

function resolved(id: string, layout: unknown, extra: Partial<ResolvedView> = {}): ResolvedView {
  const tree = parseLayout(layout);
  if (!tree.ok) {
    throw new Error(tree.error);
  }
  return { id, title: id.toUpperCase(), layout: layout as ResolvedView["layout"], tree: tree.value, ...extra };
}

const work = resolved("work", ["row", {}, ["tabs", { id: "main" }, "omfp:chat"], "./widgets/tests", "omfp:chat"]);
const solo = resolved("solo", "omfp:chat", { init: "workspace" });
const ops = resolved("ops", ["row", {}, "omfp:chat", "./widgets/tests"], { init: "user" });
const views: Views = { views: [ops, solo, work], defaultId: "work", panels: [], error: undefined };

const noop = () => {};
const commands: Command[] = [
  { id: "view.switch", title: "Switch view", aliases: ["view"], run: noop },
  { id: "demo.solo", title: "Show solo", init: "workspace", aliases: ["solo"], run: noop },
  { id: "tests.run", title: "Run tests", widget: "./widgets/tests", enabled: () => false, run: noop },
];
const bindings: Binding[] = [
  { mode: "normal", keys: "g v", command: "view.pick" },
  { mode: "normal", keys: "g h", command: "demo.solo", source: "init:workspace" },
  { mode: "insert", keys: "Ctrl-t", command: "tests.run", args: ["unit"], source: "workspace" },
];

describe("window state", () => {
  // spec: PRT-511
  test("a view with live changes says so, and lists the declared tabs this window closed in it", () => {
    const tests = work.tree.kind === "widget" ? undefined : work.tree.children[1];
    const hidden = {
      "w1/work": [
        { keys: ["./widgets/tests#0"], node: tests, title: "Tests", widgets: ["./widgets/tests"] },
        // The init files declare another node there since: it shows, so it is not reported.
        {
          keys: ["omfp:chat#0"],
          node: { kind: "widget", name: "omfp:chat", props: { old: true } },
          title: "Chat",
          widgets: [],
        },
      ],
    };
    const source = { manifest: { default: "work", views: { work: { title: "WORK", layout: work.layout } } } };
    const report = windowReport({
      workspaceId: "w1",
      threadId: "t1",
      focused: true,
      views,
      shown: work,
      commands: [],
      bindings,
      live: ["ops"],
      hidden,
      source,
    });
    expect(report.views?.map(({ id, live, hiddenTabs }) => ({ id, live, hiddenTabs }))).toEqual([
      { id: "ops", live: true, hiddenTabs: undefined },
      { id: "solo", live: undefined, hiddenTabs: undefined },
      { id: "work", live: undefined, hiddenTabs: ["Tests"] },
    ]);
  });

  // spec: UI-1160
  test("each view says where it comes from and its widgets", () => {
    const report = windowReport({
      workspaceId: "w1",
      threadId: "t1",
      focused: true,
      views,
      shown: work,
      commands: [],
      bindings,
    });
    expect(report).toEqual({
      threadId: "t1",
      focused: true,
      modus: null,
      activeView: "work",
      defaultView: "work",
      views: [
        { id: "ops", title: "OPS", source: "user_init", widgets: ["omfp:chat", "./widgets/tests"] },
        { id: "solo", title: "SOLO", source: "workspace_init", widgets: ["omfp:chat"] },
        { id: "work", title: "WORK", source: "manifest", widgets: ["omfp:chat", "./widgets/tests"] },
      ],
      commands: [],
    });

    const builtin: Views = { views: [BUILTIN_VIEW], defaultId: "default", panels: [], error: undefined };
    const fallback = windowReport({
      workspaceId: "w1",
      threadId: undefined,
      focused: false,
      views: builtin,
      shown: BUILTIN_VIEW,
      commands: [],
      bindings,
    });
    expect(fallback.views?.map((view) => view.source)).toEqual(["builtin"]);
  });

  // spec: UI-351
  test("only commands of init files and widgets are reported, with who registered them and their keys", () => {
    const report = windowReport({
      workspaceId: "w1",
      threadId: undefined,
      focused: false,
      views,
      shown: work,
      commands,
      bindings,
    });
    expect(report.commands).toEqual([
      {
        id: "demo.solo",
        title: "Show solo",
        aliases: ["solo"],
        source: "workspace_init",
        widget: null,
        enabled: true,
        bindings: [{ mode: "normal", keys: "g h", args: [] }],
      },
      {
        id: "tests.run",
        title: "Run tests",
        aliases: [],
        source: "widget",
        widget: "./widgets/tests",
        enabled: false,
        bindings: [{ mode: "insert", keys: "Ctrl-t", args: ["unit"] }],
      },
    ]);
  });

  // spec: UI-1160
  test("a window without a workspace reports no views", () => {
    expect(
      windowReport({
        workspaceId: undefined,
        threadId: undefined,
        focused: true,
        views,
        shown: work,
        commands: [],
        bindings,
      }),
    ).toEqual({
      threadId: null,
      focused: true,
      modus: null,
      activeView: null,
      defaultView: null,
      views: [],
      commands: [],
    });
  });

  // spec: UI-1706
  test("a standalone window reports workspace mode before resolving its destination", () => {
    expect(
      windowReport({
        workspaceId: undefined,
        threadId: undefined,
        standalone: true,
        focused: true,
        views,
        shown: work,
        commands: [],
        bindings,
      }),
    ).toMatchObject({ context: "workspace", threadId: null, activeView: null, views: [] });
  });

  // spec: UI-1160
  test("a layout's widgets are listed once each, in layout order", () => {
    expect(widgetsOf(work.tree)).toEqual(["omfp:chat", "./widgets/tests"]);
  });

  // spec: UI-1232
  test("a desktop window reports the native window its shell gave the page; a browser tab reports none", () => {
    const native = { host: "pike", pid: 4242, title: "omfp · 2" };
    expect(desktopWindow({ omfpDesktop: native })).toEqual(native);
    for (const page of [{}, { omfpDesktop: null }, { omfpDesktop: { host: "pike", pid: "4242", title: "omfp · 2" } }]) {
      expect(desktopWindow(page)).toBeNull();
    }
    const input = {
      workspaceId: undefined,
      threadId: undefined,
      focused: true,
      views,
      shown: work,
      commands: [],
      bindings,
    };
    expect(windowReport({ ...input, desktop: native }).desktop).toEqual(native);
    expect(windowReport({ ...input, desktop: null }).desktop).toBeNull();
  });

  // spec: UI-1232
  test("the page follows the shell retitling its native window, and stops when told", () => {
    const page = Object.assign(new EventTarget(), { omfpDesktop: { host: "pike", pid: 4242, title: "omfp · 2" } });
    const seen: unknown[] = [];
    const stop = followDesktopWindow(page, (desktop) => seen.push(desktop));
    page.omfpDesktop = { host: "pike", pid: 4242, title: "Fix the parser — omfp · 2" };
    page.dispatchEvent(new Event(DESKTOP_CHANGED));
    expect(seen).toEqual([{ host: "pike", pid: 4242, title: "Fix the parser — omfp · 2" }]);
    stop();
    page.omfpDesktop = { host: "pike", pid: 4242, title: "omfp · 2" };
    page.dispatchEvent(new Event(DESKTOP_CHANGED));
    expect(seen.length).toBe(1);
  });

  // spec: UI-1230
  test("the page's title is the selected thread's, else the view's, else omfp", () => {
    expect(documentTitle("Fix the parser", "work")).toBe("Fix the parser — omfp");
    expect(documentTitle(undefined, "work")).toBe("work — omfp");
    expect(documentTitle(undefined, undefined)).toBe("omfp");
    expect(documentTitle("  ", "  ")).toBe("omfp");
  });
});
