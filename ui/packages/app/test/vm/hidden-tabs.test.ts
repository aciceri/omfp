/** L1: the declared tabs a window closed, as data (UI-1130..UI-1133). */

import { describe, expect, test } from "bun:test";
import { declaredTree, liveViewIds } from "../../src/view/edit.ts";
import {
  decodeHiddenTabs,
  type HiddenTab,
  hiddenAt,
  hiddenIn,
  NO_HIDDEN_TABS,
  namesCommand,
  withHidden,
  withoutWorkspace,
  withShown,
} from "../../src/vm/hidden-tabs.ts";

const tab = (key: string, title = key): HiddenTab => ({
  keys: ["tabs#0", `${key}#0`],
  node: { kind: "widget", name: key, props: {} },
  title,
  widgets: [key],
});

describe("hidden tabs", () => {
  // spec: UI-1130
  test("hidden per workspace and view, by keys and node; hiding again replaces", () => {
    let all = withHidden(NO_HIDDEN_TABS, "w1/work", tab("a"));
    all = withHidden(all, "w1/work", tab("b"));
    all = withHidden(all, "w1/work", tab("a", "A again"));
    all = withHidden(all, "w2/work", tab("a"));
    expect(hiddenIn(all, "w1/work").map(({ title }) => title)).toEqual(["b", "A again"]);
    expect(hiddenAt(all, "w1/work", ["tabs#0", "a#0"], { kind: "widget", name: "a", props: {} })?.title).toBe(
      "A again",
    );
    // Another node at those keys is not the hidden one.
    expect(hiddenAt(all, "w1/work", ["tabs#0", "a#0"], { kind: "widget", name: "a", props: { x: 1 } })).toBeUndefined();
    expect(hiddenIn(all, "w1/other")).toEqual([]);
  });

  // spec: UI-1130
  test("kept in localStorage: invalid entries are left out", () => {
    const stored = JSON.parse(JSON.stringify({ "w1/work": [tab("a"), { keys: "no" }], bad: 3 }));
    expect(decodeHiddenTabs(stored)).toEqual({ "w1/work": [tab("a")] });
    expect(decodeHiddenTabs([])).toBeUndefined();
  });

  // spec: UI-1131
  test("shown again one by one, or every view of a workspace at once (:view-reset)", () => {
    let all = withHidden(NO_HIDDEN_TABS, "w1/work", tab("a"));
    all = withHidden(all, "w1/work", tab("b"));
    all = withHidden(all, "w1/ops", tab("c"));
    all = withHidden(all, "w2/work", tab("d"));
    expect(withShown(all, "w1/work", () => false)).toBe(all);
    expect(
      hiddenIn(
        withShown(all, "w1/work", (entry) => entry.title === "a"),
        "w1/work",
      ),
    ).toEqual([tab("b")]);
    expect(Object.keys(withShown(all, "w1/ops", () => true))).toEqual(["w1/work", "w2/work"]);
    expect(withoutWorkspace(all, "w1")).toEqual({ "w2/work": [tab("d")] });
    expect(withoutWorkspace(all, "w3")).toBe(all);
  });

  // spec: UI-1132
  test("a command is a widget's when its id starts with the widget's name and a dot", () => {
    expect(namesCommand("viewer", "viewer.open")).toBe(true);
    expect(namesCommand("./widgets/viewer", "viewer.open")).toBe(true);
    expect(namesCommand("omfp:changes", "changes.refresh")).toBe(true);
    expect(namesCommand("viewer", "viewer-open")).toBe(false);
    expect(namesCommand("view", "viewer.open")).toBe(false);
  });
});

describe("declared and live views", () => {
  const declared = { views: { a: { layout: "omfp:chat" }, b: { layout: ["tabs", {}, "omfp:chat", "x"] } } };

  // spec: UI-1133
  test("the views live changes made different, added ones included; none without live changes", () => {
    const manifest = {
      views: { a: { layout: "omfp:chat" }, b: { layout: ["tabs", {}, "omfp:chat"] }, c: { layout: "x" } },
    };
    expect(liveViewIds({ manifest, declared })).toEqual(["b", "c"]);
    expect(liveViewIds({ manifest, declared: null })).toEqual([]);
    expect(liveViewIds({ manifest })).toEqual([]);
  });

  // spec: UI-1130
  test("the declared tree is the declared manifest's while live changes replace it, else the manifest's", () => {
    const manifest = { views: { b: { layout: ["tabs", {}, "omfp:chat"] } } };
    expect(declaredTree({ manifest, declared }, "b")).toMatchObject({ kind: "tabs", children: [{}, { name: "x" }] });
    expect(declaredTree({ manifest }, "b")).toMatchObject({ kind: "tabs", children: [{ name: "omfp:chat" }] });
    expect(declaredTree({ manifest, declared }, "c")).toBeUndefined();
  });
});
