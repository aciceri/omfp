/** The flavor plugin (`index.ts`): which parts it loads with which options, and what each declares. */

import { describe, expect, test } from "bun:test";
import type { Context } from "../../../daemon/src/workspace/api.ts";
import flavor, {
  BINDINGS,
  DEFAULT_LAYOUT,
  fileViewersPlugin,
  githubPlugin,
  gitPlugin,
  keysPlugin,
  layoutPlugin,
  livePlugin,
  longTasksPlugin,
  readersPlugin,
  SLOTS,
  settingsPlugin,
  THREADS,
  UI,
  WIDGETS,
  webPlugin,
  widgetEntry,
  widgetsPlugin,
} from "../../src/index.ts";

interface Plugin {
  name: string;
  inject?: string[];
  apply(ctx: Context, options?: unknown): void;
}

/** The parts whose declarations these tests check; the others (activity, predict, live) are only seen loaded. */
const APPLIED = new Set([
  "flavor",
  "flavor-layout",
  "flavor-keys",
  "flavor-settings",
  "flavor-widgets",
  "flavor-file-viewers",
  "flavor-web",
  "flavor-git",
  "flavor-git-roots",
  "flavor-github",
]);

/** What a fake context saw: the plugins loaded with their options, then every declaration as `[kind, …args]`. */
function load(options?: Parameters<typeof flavor.apply>[1]) {
  const plugins: [string, unknown][] = [];
  const declared: unknown[][] = [];
  const ctx = {
    plugin(plugin: Plugin, pluginOptions?: unknown) {
      plugins.push([plugin.name, pluginOptions]);
      if (APPLIED.has(plugin.name)) plugin.apply(ctx as unknown as Context, pluginOptions);
    },
    views: { define: (...args: unknown[]) => declared.push(["view", ...args]) },
    shell: { slot: (...args: unknown[]) => declared.push(["slot", ...args]) },
    keys: { bindIn: (...args: unknown[]) => declared.push(["key", ...args]) },
    settings: (...args: unknown[]) => declared.push(["settings", ...args]),
    widgets: { define: (...args: unknown[]) => declared.push(["widget", ...args]) },
    window: { load: (...args: unknown[]) => declared.push(["window", ...args]) },
    agents: { uri: (scheme: string) => declared.push(["uri", scheme]) },
    vcs: { define: (name: string) => declared.push(["vcs", name]) },
    methods: { define: (name: string) => declared.push(["method", name]) },
    omfp: { path: "/work/w1" },
  };
  ctx.plugin(flavor as Plugin, options);
  const of = (kind: string) => declared.filter(([seen]) => seen === kind).map(([, ...args]) => args);
  return { plugins: plugins.slice(1), of };
}

describe("the flavor plugin", () => {
  // spec: DMN-1219, DMN-1470, AGT-510
  test("by default loads every part with its defaults; the URI parts load in workspace hosts only, live in the user host", () => {
    const { plugins, of } = load();
    expect(plugins).toEqual([
      ["flavor-layout", {}],
      ["flavor-keys", undefined],
      ["flavor-settings", undefined],
      ["flavor-widgets", {}],
      ["flavor-file-viewers", undefined],
      ["flavor-web", {}],
      ["flavor-git", undefined],
      ["flavor-git-roots", undefined],
      ["flavor-github", {}],
      ["flavor-readers", {}],
      ["flavor-activity", {}],
      ["flavor-long-tasks", undefined],
      ["flavor-predict", {}],
      ["flavor-live", {}],
    ]);
    expect([
      webPlugin.inject,
      githubPlugin.inject,
      readersPlugin.inject,
      longTasksPlugin.inject,
      livePlugin.inject,
    ]).toEqual([["omfp"], ["omfp"], ["omfp"], ["omfp"], ["auth"]]);
    expect([layoutPlugin, keysPlugin, settingsPlugin, widgetsPlugin].map((plugin) => "inject" in plugin)).toEqual([
      false,
      false,
      false,
      false,
    ]);
    expect(of("view")).toEqual([["default", { title: "Default", layout: DEFAULT_LAYOUT }]]);
    expect(of("slot")).toEqual(Object.entries(SLOTS));
    expect(of("key").length).toBe(BINDINGS.length);
    expect(of("key")[0]).toEqual(["threads", "j", "thread.next"]);
    expect(of("settings")).toEqual([[{ ui: UI, threads: THREADS }]]);
    expect(of("widget").slice(2)).toEqual(Object.keys(WIDGETS).map((name) => [name, widgetEntry(name)]));
    expect("inject" in fileViewersPlugin).toBe(false);
    expect(of("window")).toEqual([[expect.stringMatching(/file-viewers\/window\/index\.ts$/)]]);
    expect(of("uri")).toEqual([["https"], ["http"], ["pr"], ["issue"]]);
    expect("inject" in gitPlugin).toBe(false);
    expect(of("vcs")).toEqual([["git"]]);
    expect(of("method")).toEqual([["git.roots"]]);
  });

  // spec: DMN-1219, AGT-510
  test("`false` leaves a part out; an object configures it", () => {
    const { plugins, of } = load({
      keys: false,
      settings: false,
      git: false,
      github: false,
      readers: false,
      fileViewers: false,
      activity: false,
      longTasks: false,
      predict: false,
      live: false,
      web: { private: false },
      widgets: { exclude: ["terminal", "web"] },
      layout: { title: "Main", slots: { phoneBar: false, main: "omfp:header" } },
    });
    expect(plugins.map(([name]) => name)).toEqual(["flavor-layout", "flavor-widgets", "flavor-web"]);
    expect(plugins.find(([name]) => name === "flavor-web")?.[1]).toEqual({ private: false });
    expect([of("key"), of("settings"), of("vcs"), of("method")]).toEqual([[], [], [], []]);
    expect(of("uri")).toEqual([["https"], ["http"]]);
    expect(of("window")).toEqual([]);
    expect(of("widget").map(([name]) => name)).not.toContain("terminal");
    expect(of("widget").length).toBe(Object.keys(WIDGETS).length - 1);
    expect(of("view")).toEqual([["default", { title: "Main", layout: DEFAULT_LAYOUT }]]);
    expect(of("slot")).toEqual([
      ["left", "omfp:threads"],
      ["modeLine", "omfp:views"],
      ["transcriptRail", "omfp:rail"],
      ["main", "omfp:header"],
    ]);
    // No default view, the slots kept.
    expect(load({ layout: { view: false } }).of("view")).toEqual([]);
    expect(load({ layout: false }).of("slot")).toEqual([]);
  });

  // spec: UI-1265, DMN-1219
  test("layout owns the control widgets of its active slots, even with ready widgets disabled", () => {
    const controls = (options?: Parameters<typeof flavor.apply>[1]) =>
      load(options)
        .of("widget")
        .filter(([name]) => name === "views" || name === "areas");
    expect(controls({ widgets: false })).toEqual([
      ["views", expect.stringMatching(/\/widgets\/views\/index\.tsx$/)],
      ["areas", expect.stringMatching(/\/widgets\/areas\/index\.tsx$/)],
    ]);
    expect(controls({ layout: { slots: { modeLine: false, phoneBar: "omfp:custom" } } })).toEqual([]);
    expect(controls({ layout: false })).toEqual([]);
  });
});
