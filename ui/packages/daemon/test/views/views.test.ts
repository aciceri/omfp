// The `views/<id>` topic built from what a workspace's init.ts declares, the widget base serving its modules compiled,
// `workspaces.reload_init`, and the live edits (`views.set`, mounts, stored widget state) that last until a reload.
import { Database } from "bun:sqlite";

import { afterEach, expect, test } from "bun:test";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ReloadedInit, ViewsState } from "@omfp/protocol";
import { until, within } from "../kernel/support.ts";
import { call, get, type ViewsTest, views, viewsTest, widgetPath, writeFiles } from "./support.ts";

const running: ViewsTest[] = [];

afterEach(async () => {
  for (const test of running.splice(0)) await test.stop();
});

async function started(...args: Parameters<typeof viewsTest>): Promise<ViewsTest> {
  const test = await viewsTest(...args);
  running.push(test);
  return test;
}

const INIT = `
export default function apply(ctx) {
  ctx.widgets.define("clock", "../ui/clock.tsx");
  ctx.views.define("main", { title: "Main", layout: ["row", {}, "omfp:chat", "./widgets/clock"] });
  ctx.keys.bind("spc c", "view.switch", "main");
}
`;

const CLOCK = `
import { useState } from "react";
import { format } from "../lib/format.ts";
type Props = { label?: string };
export default function Clock({ label }: Props) {
  const [now] = useState<number>(0);
  return <span className="clock">{label}{format(now)}</span>;
}
`;

const FORMAT = 'export const format = (n: number): string => String(n) + "s";\n';

const WORKSPACE = { ".omfp/init.ts": INIT, "ui/clock.tsx": CLOCK, "lib/format.ts": FORMAT };

function hasView(state: ViewsState, id: string): boolean {
  const manifest = state.manifest as { views?: Record<string, unknown> } | null | undefined;
  return manifest?.views?.[id] !== undefined;
}

// spec: DMN-970
test("an init.ts declaring a view, a widget and a key makes the views topic's snapshot", async () => {
  const t = await started(WORKSPACE);
  const state = await views(t, "the declared view", (state) => hasView(state, "main") && state.widgets.length === 1);
  expect(state.manifest).toEqual({
    views: { main: { title: "Main", layout: ["row", {}, "omfp:chat", "./widgets/clock"] } },
  });
  const file = join(t.folder, "ui", "clock.tsx");
  expect(state.widgets).toEqual([
    { name: "clock", source: "workspace", version: expect.stringMatching(/^[0-9a-f]{16}$/), entry: file.slice(1) },
  ]);
  expect(state.keymap).toEqual([{ keys: "spc c", command: "view.switch", args: ["main"], mode: "normal" }]);
  expect(state.init ?? null).toBeNull();
  expect(state.stored).toEqual({});
});

// spec: DMN-971
test("a workspace without declared views shows the default manifest", async () => {
  const t = await started({ ".omfp/init.ts": "export default () => {};\n" });
  const state = await views(t, "the default view", (state) => hasView(state, "default"));
  expect(state.manifest).toMatchObject({ default: "default", views: { default: { title: "Default" } } });
  expect(state.widgets).toEqual([]);
});

// spec: DMN-972
test("the widget base serves a widget's entry and its relative imports compiled for the browser", async () => {
  const t = await started(WORKSPACE);
  const state = await views(t, "the widget", (state) => state.widgets.length === 1);
  const widget = state.widgets[0];
  if (widget === undefined) throw new Error("no widget");
  const entry = await get(t, widgetPath(t, widget));
  expect(entry.status).toBe(200);
  expect(entry.headers.get("content-type")).toStartWith("text/javascript");
  const module = await entry.text();
  expect(module).toContain('from "react/jsx-runtime"');
  expect(module).toContain('from "../lib/format.ts"');
  expect(module).not.toContain("type Props");
  expect(module).not.toContain("compileError");
  // The browser resolves the relative import against the entry's URL: the lib's own URL serves it, compiled too.
  const lib = await get(t, new URL("../lib/format.ts", `${t.origin}${widgetPath(t, widget)}`).pathname);
  expect(lib.status).toBe(200);
  expect(await lib.text()).not.toContain(": number");
  // Nothing outside the workspace's folders, nor a wrong key.
  expect((await get(t, `${t.widgetBase}/${t.id}/clock/${widget.version}/etc/passwd`)).status).toBe(404);
  expect((await get(t, `/widgets/wrong/${t.id}/clock/${widget.version}/${widget.entry}`)).status).toBe(404);
});

// spec: DMN-1600
test("only current widget JavaScript and its declared import graph are marked for offline retention", async () => {
  const t = await started({ ...WORKSPACE, "lib/unrelated.ts": "export const secret = 'not a widget import';\n" });
  const [widget] = (await views(t, "the widget", (state) => state.widgets.length === 1)).widgets;
  if (widget === undefined) throw new Error("no widget");
  const path = widgetPath(t, widget);
  const related = (name: string) => new URL(`../lib/${name}`, `${t.origin}${path}`).pathname;
  const marker = "x-omfp-offline-module";
  expect((await get(t, path)).headers.get(marker)).toBe("1");
  expect((await get(t, related("format.ts"))).headers.get(marker)).toBe("1");
  expect((await get(t, related("unrelated.ts"))).headers.get(marker)).toBeNull();
  expect((await get(t, path.replace(`/${widget.version}/`, "/stale/"))).headers.get(marker)).toBeNull();
});

// spec: DMN-973
test("a widget whose graph does not compile is served as a stand-in carrying the first error", async () => {
  const t = await started({ ...WORKSPACE, "lib/format.ts": "export const format = (n: number => n;\n" });
  const state = await views(t, "the widget", (state) => state.widgets.length === 1);
  const widget = state.widgets[0];
  if (widget === undefined) throw new Error("no widget");
  const reply = await get(t, widgetPath(t, widget));
  expect(reply.headers.has("x-omfp-offline-module")).toBe(false);
  const module = await reply.text();
  expect(module).toContain("export const compileError = ");
  const error = JSON.parse(/export const compileError = (.*);/.exec(module)?.[1] ?? "null") as Record<string, unknown>;
  expect(error).toMatchObject({ file: "lib/format.ts", line: 1 });
  writeFileSync(join(t.folder, "ui", "bad.tsx"), 'import x from "left-pad";\nexport default () => x;\n');
  writeFiles(t.folder, {
    ".omfp/init.ts": `${INIT.replace("apply(ctx) {", 'apply(ctx) {\n  ctx.widgets.define("bad", "../ui/bad.tsx");')}`,
  });
  await call(t, "workspaces.reload_init", { workspaceId: t.id });
  const bad = (await views(t, "the bad widget", (state) => state.widgets.length === 2)).widgets[0];
  if (bad === undefined) throw new Error("no bad widget");
  const stand = await (await get(t, widgetPath(t, bad))).text();
  expect(stand).toContain('cannot import \\"left-pad\\"');
});

// spec: DMN-973, DMN-985
test("a missing relative import stops failing once the file exists: a new version, compiled", async () => {
  const parent = 'import { child } from "./child";\nexport default () => <p>{child}</p>;\n';
  const init = 'export default (ctx) => { ctx.widgets.define("parent", "../ui/parent.tsx"); };\n';
  const t = await started({ ".omfp/init.ts": init, "ui/parent.tsx": parent });
  const before = (await views(t, "the widget", (state) => state.widgets.length === 1)).widgets[0];
  if (before === undefined) throw new Error("no widget");
  expect(await (await get(t, widgetPath(t, before))).text()).toContain('cannot import \\"./child\\": no such file');
  writeFileSync(join(t.folder, "ui", "child.tsx"), 'export const child = "here";\n');
  const saved = await views(t, "the new version", (state) => state.widgets[0]?.version !== before.version);
  const after = saved.widgets[0];
  if (after === undefined) throw new Error("no widget");
  const module = await (await get(t, widgetPath(t, after))).text();
  expect(module).not.toContain("compileError");
  expect(module).toContain('from "./child"');
});

// spec: DMN-985
test("a widget entry missing at first is followed: creating it publishes a new version, compiled", async () => {
  const init = 'export default (ctx) => { ctx.widgets.define("late", "../ui/late.tsx"); };\n';
  // `ui/` holds no module, so only the missing entry's nearest existing folder makes it watched.
  const t = await started({ ".omfp/init.ts": init, "ui/notes.txt": "later\n" });
  const before = (await views(t, "the widget", (state) => state.widgets.length === 1)).widgets[0];
  if (before === undefined) throw new Error("no widget");
  writeFileSync(join(t.folder, "ui", "late.tsx"), "export default () => <p>late</p>;\n");
  const after = (await views(t, "the new version", (state) => state.widgets[0]?.version !== before.version)).widgets[0];
  if (after === undefined) throw new Error("no widget");
  expect(await (await get(t, widgetPath(t, after))).text()).not.toContain("compileError");
});

// spec: DMN-985
test("an import resolving to a renamed file follows it: saving the new file publishes a new version", async () => {
  const parent = 'import { helper } from "./helper";\nexport default () => <p>{helper}</p>;\n';
  const init = 'export default (ctx) => { ctx.widgets.define("parent", "../ui/parent.tsx"); };\n';
  const t = await started({
    ".omfp/init.ts": init,
    "ui/parent.tsx": parent,
    "ui/helper.ts": "export const helper = 1;\n",
  });
  const first = (await views(t, "the widget", (state) => state.widgets.length === 1)).widgets[0]?.version;
  renameSync(join(t.folder, "ui", "helper.ts"), join(t.folder, "ui", "helper.tsx"));
  const renamed = (await views(t, "the renamed import", (state) => state.widgets[0]?.version !== first)).widgets[0];
  writeFileSync(join(t.folder, "ui", "helper.tsx"), "export const helper = 2;\n");
  await views(t, "the saved import", (state) => state.widgets[0]?.version !== renamed?.version);
});

// spec: DMN-974, PRT-330
test("an edited init.ts changes nothing until workspaces.reload_init evaluates it again", async () => {
  const t = await started(WORKSPACE);
  await views(t, "the first view", (state) => hasView(state, "main"));
  writeFiles(t.folder, {
    ".omfp/init.ts": INIT.replace(
      "ctx.keys.bind",
      'ctx.views.define("second", { title: "Second", layout: "omfp:chat" });\n  ctx.keys.bind',
    ),
  });
  expect(hasView(t.client.model.views.get(t.id) as ViewsState, "second")).toBe(false);
  const reloaded = (await call(t, "workspaces.reload_init", { workspaceId: t.id })) as ReloadedInit;
  expect(reloaded.workspaces).toEqual([
    { workspaceId: t.id, loaded: [join(t.folder, ".omfp", "init.ts")], errors: [] },
  ]);
  await views(t, "the new view", (state) => hasView(state, "second") && hasView(state, "main"));
});

// spec: DMN-975
test("an init file that fails to load is the window-side init module's compile error", async () => {
  const t = await started(WORKSPACE);
  await views(t, "the first view", (state) => hasView(state, "main"));
  writeFiles(t.folder, { ".omfp/init.ts": "export default function apply(ctx) {\n  ctx.views.define(;\n}\n" });
  const reloaded = (await call(t, "workspaces.reload_init", {})) as ReloadedInit;
  expect(reloaded.workspaces[0]?.errors).toHaveLength(1);
  const state = await views(t, "the init error", (state) => typeof state.init === "string");
  const module = await (await get(t, `${t.widgetBase}/init/${t.id}/${state.init}/init.ts`)).text();
  const error = JSON.parse(/export const compileError = (\{.*\});/.exec(module)?.[1] ?? "null") as Record<
    string,
    unknown
  >;
  expect(error).toMatchObject({ file: ".omfp/init.ts", line: 2 });
  // Its views are gone with it: the default view stands in.
  expect(hasView(state, "default")).toBe(true);
});

// spec: DMN-976
test("window modules of the workspace and of the user's init file are served through the init modules", async () => {
  const t = await started(
    {
      ".omfp/init.ts": 'export default (ctx) => { ctx.window.load("../ui/window.tsx"); };\n',
      "ui/window.tsx": 'import { helper } from "./helper.ts";\nexport default (omfp: unknown) => helper(omfp);\n',
      "ui/helper.ts": "export const helper = (omfp: unknown) => () => void omfp;\n",
    },
    {
      userInit: {
        "init.ts": 'export default (ctx) => { ctx.window.load("./user-window.ts"); };\n',
        "user-window.ts": "export default () => {};\n",
      },
    },
  );
  const state = await views(t, "the window module", (state) => typeof state.init === "string");
  const workspace = await (await get(t, `${t.widgetBase}/init/${t.id}/${state.init}/init.ts`)).text();
  const imported = /"url":"([^"]+)"/.exec(workspace)?.[1];
  expect(imported).toEndWith(`${t.folder}/ui/window.tsx`);
  const windowModule = await (await get(t, imported ?? "")).text();
  expect(windowModule).toContain('from "./helper.ts"');
  expect((await get(t, new URL("./helper.ts", `${t.origin}${imported}`).pathname)).status).toBe(200);
  await until(t.client, "the user init version", (model) => typeof model.index.init === "string");
  const user = await (await get(t, `${t.widgetBase}/init/user/${t.client.model.index.init}/init.ts`)).text();
  expect(user).toContain("/config/user-window.ts");
  expect(workspace).not.toContain("user-window");
});

// spec: DMN-1477, DMN-1478
test("window scopes list modules in declaration order and serve compile failures only at the affected entry", async () => {
  const init = (first: string, last: string, prefix = ".") =>
    `export default (ctx) => {
      ctx.window.load("${prefix}/${first}");
      ctx.window.load("${prefix}/${last}");
    };\n`;
  const files = {
    "z-first.ts": "export default () => {};\n",
    "a-last.ts": 'import "./broken.ts"; export default () => {};\n',
    "broken.ts": "const bad = ;\n",
  };
  const t = await started(
    { ".omfp/init.ts": init("z-first.ts", "a-last.ts", ".."), ...files },
    { userInit: { "init.ts": init("z-first.ts", "a-last.ts"), ...files } },
  );
  const read = async (scope: string, version: string | null) => {
    const entry = await (await get(t, `${t.widgetBase}/init/${scope}/${version}/init.ts`)).text();
    const modules: { file: string; url: string }[] = JSON.parse(
      /export const windowModules = (\[.*\]);/.exec(entry)?.[1] ?? "[]",
    );
    expect(entry).not.toContain("compileError");
    return modules;
  };
  const state = await views(t, "the workspace init version", (state) => typeof state.init === "string");
  if (state.init === undefined) throw new Error("no workspace init");
  await until(t.client, "the user init version", (model) => typeof model.index.init === "string");
  const userVersion = t.client.model.index.init;
  const workspace = await read(t.id, state.init);
  const user = await read("user", userVersion);
  expect(workspace.map(({ file }) => file)).toEqual(["z-first.ts", "a-last.ts"]);
  expect(user.map(({ file }) => file)).toEqual([join(t.dir, "config/z-first.ts"), join(t.dir, "config/a-last.ts")]);
  for (const [first, last] of [workspace, user]) {
    expect(await (await get(t, first?.url ?? "")).text()).toContain("as default");
    expect(await (await get(t, last?.url ?? "")).text()).toMatch(/export const compileError = .*broken\.ts/);
  }
  writeFileSync(join(t.dir, "config/init.ts"), init("a-last.ts", "z-first.ts"));
  await call(t, "workspaces.reload_init", {});
  await until(t.client, "the reordered user init version", (model) => {
    const version = model.index.init;
    return version !== null && version !== userVersion;
  });
  expect((await read("user", t.client.model.index.init)).map(({ file }) => file)).toEqual(
    user.map(({ file }) => file).reverse(),
  );
});

// spec: DMN-976, DMN-1272
test("the user's window modules reach windows without any workspace, and follow their files", async () => {
  const t = await started(null, {
    userInit: {
      "init.ts": 'export default (ctx) => { ctx.window.load("./user-window.ts"); };\n',
      "user-window.ts": "export default () => {};\n",
    },
  });
  await until(t.client, "the user init version", (model) => typeof model.index.init === "string");
  const version = t.client.model.index.init;
  const init = await get(t, `${t.widgetBase}/init/user/${version}/init.ts`);
  expect(init.status).toBe(200);
  expect(await init.text()).toContain("/config/user-window.ts");
  writeFileSync(join(t.dir, "config", "user-window.ts"), "export default () => () => {};\n");
  await until(t.client, "a new user init version", (model) => {
    const now = model.index.init;
    return typeof now === "string" && now !== version;
  });
});

// spec: DMN-1290, PRT-470
test("the user's widgets reach windows without any workspace, served under the user scope, and follow their files", async () => {
  const t = await started(null, {
    userInit: {
      "init.ts": 'export default (ctx) => { ctx.widgets.define("canvas", "./canvas/index.tsx"); };\n',
      "canvas/index.tsx": 'import { text } from "./text.ts";\nexport default () => <p>{text}</p>;\n',
      "canvas/text.ts": 'export const text = "empty";\n',
    },
  });
  await until(t.client, "the user's widgets", (model) => model.index.widgets.length === 1);
  const [canvas] = t.client.model.index.widgets;
  if (canvas === undefined) throw new Error("no canvas");
  const file = join(t.dir, "config", "canvas", "index.tsx");
  expect(canvas).toEqual({
    name: "canvas",
    source: "user",
    version: expect.stringMatching(/^[0-9a-f]{16}$/),
    entry: file.slice(1),
  });
  const url = `${t.widgetBase}/user/canvas/${canvas.version}/${canvas.entry}`;
  const entry = await get(t, url);
  expect(entry.status).toBe(200);
  expect(await entry.text()).toContain('jsx("p"');
  // Its relative imports load from the same URL tree; files outside the user scope's folders do not.
  expect((await get(t, new URL("./text.ts", `${t.origin}${url}`).pathname)).status).toBe(200);
  expect((await get(t, `${t.widgetBase}/user/canvas/${canvas.version}${t.dir}/elsewhere.ts`)).status).toBe(404);
  // A saved file publishes a new version.
  writeFileSync(join(t.dir, "config", "canvas", "text.ts"), 'export const text = "saved";\n');
  await until(t.client, "a new version", (model) => {
    const now = model.index.widgets[0]?.version;
    return now !== undefined && now !== canvas.version;
  });
});

// spec: DMN-1290
test("the user scope serves a user widget's whole graph, the files its relative imports reach outside its folders too", async () => {
  const t = await started(null, {
    userInit: {
      "init.ts": 'export default (ctx) => { ctx.widgets.define("panel", "../project/ui/panel.tsx"); };\n',
      "../project/ui/panel.tsx": 'import { text } from "../shared.ts";\nexport default () => <p>{text}</p>;\n',
      "../project/shared.ts": 'export const text = "shared";\n',
    },
  });
  await until(t.client, "the user's widgets", (model) => model.index.widgets.length === 1);
  const [panel] = t.client.model.index.widgets;
  if (panel === undefined) throw new Error("no panel");
  const url = `${t.widgetBase}/user/panel/${panel.version}/${panel.entry}`;
  expect((await get(t, url)).status).toBe(200);
  expect((await get(t, new URL("../shared.ts", `${t.origin}${url}`).pathname)).status).toBe(200);
  expect((await get(t, `${t.widgetBase}/user/panel/${panel.version}${t.dir}/elsewhere.ts`)).status).toBe(404);
});

// spec: DMN-972, DMN-974, DMN-1290, DMN-1918
test("an unchanged user widget stays fetchable while init reloads, then loses access when removed", async () => {
  const declare = 'ctx.widgets.define("panel", "../project/ui/panel.tsx");';
  const entered = Promise.withResolvers<void>();
  const snapshots: string[][] = [];
  const t = await started(null, {
    userInit: {
      "init.ts": `export default (ctx) => { ${declare} };`,
      "../project/ui/panel.tsx": 'import { text } from "../shared.ts";\nexport default () => <p>{text}</p>;\n',
      "../project/shared.ts": 'export const text = "shared";\n',
      "../private/other.ts": 'export const text = "other";\n',
    },
    features: [
      {
        install(k) {
          k.user.onChange(({ widgets, methods }) => {
            snapshots.push(widgets.map(({ name }) => name));
            if (methods.some(({ name }) => name === "reload.resume")) entered.resolve();
          });
        },
      },
    ],
  });
  await until(t.client, "the initial panel", (model) => model.index.widgets.length === 1);
  const [panel] = t.client.model.index.widgets;
  if (panel === undefined) throw new Error("The first init must publish the panel so the browser can request it");
  const url = `${t.widgetBase}/user/panel/${panel.version}/${panel.entry}`;
  const init = join(t.dir, "config", "init.ts");
  snapshots.length = 0;
  writeFileSync(
    init,
    `export default async (ctx) => {
    await new Promise(resolve => ctx.methods.define("reload.resume", () => { resolve(); return null; }));
    ${declare}
  };`,
  );
  const reload = call(t, "workspaces.reload_init", {});
  await within("the replacement init before it redeclares the widget", entered.promise);
  try {
    expect((await get(t, url)).status).toBe(200);
    expect((await get(t, new URL("../shared.ts", `${t.origin}${url}`).pathname)).status).toBe(200);
    expect((await get(t, `${t.widgetBase}/user/panel/${panel.version}${t.dir}/private/other.ts`)).status).toBe(404);
  } finally {
    await call(t, "user.call", { method: "reload.resume", params: {} });
    await reload;
  }
  expect(snapshots.length).toBeGreaterThan(0);
  expect(snapshots.every((names) => names.length === 1 && names[0] === "panel")).toBe(true);
  expect(t.client.model.index.widgets).toEqual([panel]);
  writeFileSync(init, "export default () => {};");
  await call(t, "workspaces.reload_init", {});
  await until(t.client, "the removed panel", (model) => model.index.widgets.length === 0);
  expect((await get(t, url)).status).toBe(404);
});

// spec: DMN-1441, PRT-611
test("a shell slot the user's init file fills with a module path reaches windows without any workspace", async () => {
  const t = await started(null, {
    userInit: {
      "init.ts":
        'export default (ctx) => { ctx.shell.slot("left", "./left/index.tsx"); ctx.shell.slot("modeLine", "omfp:views"); };\n',
      "left/index.tsx": 'import { text } from "./text.ts";\nexport default () => <nav>{text}</nav>;\n',
      "left/text.ts": 'export const text = "repos";\n',
    },
  });
  await until(t.client, "the slot's widget", (model) => model.index.widgets.length === 1);
  expect(t.client.model.index.settings.shell).toEqual({ left: "./widgets/shell.left", modeLine: "omfp:views" });
  const [left] = t.client.model.index.widgets;
  if (left === undefined) throw new Error("no slot widget");
  expect(left).toMatchObject({
    name: "shell.left",
    source: "user",
    entry: join(t.dir, "config", "left", "index.tsx").slice(1),
  });
  const url = `${t.widgetBase}/user/shell.left/${left.version}/${left.entry}`;
  const entry = await get(t, url);
  expect(entry.status).toBe(200);
  expect(await entry.text()).toContain('jsx("nav"');
  expect((await get(t, new URL("./text.ts", `${t.origin}${url}`).pathname)).status).toBe(200);
  // A saved file publishes a new version.
  writeFileSync(join(t.dir, "config", "left", "text.ts"), 'export const text = "saved";\n');
  await until(t.client, "a new version", (model) => {
    const now = model.index.widgets[0]?.version;
    return now !== undefined && now !== left.version;
  });
});

// spec: UI-1265, DMN-972
test("the flavor's layout serves views and areas as user widget modules", async () => {
  const t = await started(
    { ".omfp/init.ts": "export default () => {};\n" },
    {
      userInit: {
        "init.ts": 'import { layoutPlugin } from "@omfp/flavor"; export default (ctx) => ctx.plugin(layoutPlugin);\n',
      },
    },
  );
  await until(
    t.client,
    "the flavor's shell controls",
    (model) =>
      model.index.widgets.some(({ name }) => name === "views") &&
      model.index.widgets.some(({ name }) => name === "areas"),
  );
  const { settings, widgets } = t.client.model.index;
  expect(settings.shell).toMatchObject({ modeLine: "omfp:views", phoneBar: "omfp:areas" });
  const state = await views(t, "the workspace's inherited controls", (state) => state.widgets.length === 2);
  for (const [name, hook] of [
    ["views", "useShellViews"],
    ["areas", "usePhoneAreas"],
  ] as const) {
    const widget = widgets.find((widget) => widget.name === name);
    if (!widget?.entry) throw new Error(`no entry for ${name}`);
    expect(widget.source).toBe("user");
    expect(state.widgets.find((item) => item.name === name)).toEqual({ ...widget, source: "workspace" });
    const module = await get(t, `${t.widgetBase}/user/${name}/${widget.version}/${widget.entry}`);
    expect(module.status).toBe(200);
    const compiled = await module.text();
    expect(compiled).not.toContain("compileError");
    expect(compiled).toContain(hook);
  }
});

// spec: DMN-1441
test("a workspace that fills no slot of its own shows the user's slot module, served as the same user widget", async () => {
  const t = await started(
    { ".omfp/init.ts": "export default () => {};\n" },
    {
      userInit: {
        "init.ts": 'export default (ctx) => { ctx.shell.slot("left", "./left.tsx"); };\n',
        "left.tsx": "export default () => <nav>repos</nav>;\n",
      },
    },
  );
  await until(t.client, "the slot's widget", (model) => model.index.widgets.length === 1);
  const state = await views(t, "the slot", (state) => state.widgets.length === 1);
  expect(state.manifest).toMatchObject({ shell: { left: "./widgets/shell.left" } });
  // The same files: the window imports it from the user scope (UI-1121).
  const [user] = t.client.model.index.widgets;
  expect(state.widgets[0]).toEqual({ ...user, source: "workspace" } as (typeof state.widgets)[0]);
});

// spec: DMN-977, DMN-985
test("a views.set overlay is live only: it survives other changes until the next reload_init", async () => {
  const t = await started(WORKSPACE);
  const before = await views(t, "the declared view", (state) => hasView(state, "main") && state.widgets.length === 1);
  const live = { views: { live: { title: "Live", layout: "omfp:chat" } } };
  await expect(call(t, "views.set", { workspaceId: t.id, manifest: live, expected: { views: {} } })).rejects.toThrow(
    "no longer are the expected manifest",
  );
  await expect(call(t, "views.set", { workspaceId: t.id, manifest: { views: {} } })).rejects.toThrow("views: no view");
  await call(t, "views.set", { workspaceId: t.id, manifest: live, expected: before.manifest });
  await views(t, "the live view", (state) => hasView(state, "live"));
  // A saved widget file publishes a new version, and the live manifest stays.
  const version = before.widgets[0]?.version;
  writeFileSync(join(t.folder, "lib", "format.ts"), `${FORMAT}// saved\n`);
  const saved = await views(t, "the new version", (state) => state.widgets[0]?.version !== version);
  expect(hasView(saved, "live")).toBe(true);
  expect(readFileSync(join(t.folder, ".omfp", "init.ts"), "utf8")).toBe(INIT);
  await call(t, "workspaces.reload_init", { workspaceId: t.id });
  await views(t, "the declared view back", (state) => hasView(state, "main") && !hasView(state, "live"));
});

// spec: PRT-510
test("the views topic carries the declared manifest while live changes replace it, and none without them", async () => {
  const t = await started(WORKSPACE);
  const declared = await views(t, "the declared view", (state) => hasView(state, "main"));
  expect(declared.declared ?? null).toBeNull();
  const live = { views: { live: { title: "Live", layout: "omfp:chat" } } };
  await call(t, "views.set", { workspaceId: t.id, manifest: live });
  const changed = await views(t, "the live view", (state) => hasView(state, "live"));
  expect(changed.declared).toEqual(declared.manifest);
  await call(t, "views.reset", { workspaceId: t.id });
  const reset = await views(t, "the declared view back", (state) => !hasView(state, "live"));
  expect(reset.declared ?? null).toBeNull();
});

// spec: DMN-1351
test("views.mount places code as a live widget and views.unmount takes it away", async () => {
  const t = await started(WORKSPACE);
  await views(t, "the declared view", (state) => hasView(state, "main"));
  const mounted = await call(t, "views.mount", {
    workspaceId: t.id,
    id: "note",
    code: "export default () => <p>note</p>;\n",
    place: "end",
  });
  expect(mounted).toEqual({ id: "note", reference: "./widgets/note", panel: false, view: "main", replaced: false });
  const state = await views(t, "the mount", (state) => state.widgets.some((widget) => widget.name === "note"));
  expect((state.manifest as { views: { main: { layout: unknown } } }).views.main.layout).toEqual([
    "row",
    {},
    "omfp:chat",
    "./widgets/clock",
    ["./widgets/note", { instance: "note" }],
  ]);
  const note = state.widgets.find((widget) => widget.name === "note");
  if (note === undefined) throw new Error("no note");
  expect(await (await get(t, widgetPath(t, note))).text()).toContain('jsx("p"');
  expect(await call(t, "views.unmount", { workspaceId: t.id, id: "note" })).toEqual({
    panel: false,
    views: ["main"],
    removedViews: [],
  });
  await expect(call(t, "views.unmount", { workspaceId: t.id, id: "note" })).rejects.toThrow("nothing is mounted");
  await call(t, "workspaces.reload_init", { workspaceId: t.id });
  await views(t, "the live widget gone", (state) => state.widgets.every((widget) => widget.name !== "note"));
});

/** WORKSPACE with a method to call: `workspace.call` answers once the workspace's host started. */
const PINGED = {
  ...WORKSPACE,
  ".omfp/init.ts": INIT.replace(
    "export default function apply(ctx) {",
    'export default function apply(ctx) {\n  ctx.methods.define("ping", () => "pong");',
  ),
};

/** Waits until the workspace's host started (a restored overlay was then checked, DMN-1350). */
async function hostStarted(t: ViewsTest): Promise<void> {
  expect(await call(t, "workspace.call", { workspaceId: t.id, method: "ping" })).toBe("pong");
}

function mainLayout(state: ViewsState): unknown {
  return (state.manifest as { views?: { main?: { layout?: unknown } } } | null)?.views?.main?.layout;
}

// spec: DMN-1350, DMN-1351
test("live changes come back after a daemon restart: the live manifest, closed mounts gone, mounted code served", async () => {
  const t = await started(PINGED);
  await views(t, "the declared view", (state) => hasView(state, "main"));
  await call(t, "views.mount", {
    workspaceId: t.id,
    id: "note",
    code: "export default () => <p>note</p>;\n",
    place: "end",
  });
  await call(t, "views.mount", {
    workspaceId: t.id,
    id: "pr-1",
    widget: "omfp:web",
    props: { url: "https://x/1" },
    place: "end",
  });
  await call(t, "views.mount", {
    workspaceId: t.id,
    id: "pr-2",
    widget: "omfp:web",
    props: { url: "https://x/2" },
    place: "end",
  });
  // A tab closed before the restart stays closed.
  await call(t, "views.unmount", { workspaceId: t.id, id: "pr-2" });
  const before = await views(t, "the mounts", (state) => state.widgets.some((widget) => widget.name === "note"));
  const layout = mainLayout(before);
  expect(layout).toEqual([
    "row",
    {},
    "omfp:chat",
    "./widgets/clock",
    ["./widgets/note", { instance: "note" }],
    ["omfp:web", { url: "https://x/1", instance: "pr-1" }],
  ]);
  await t.restart();
  const restored = await views(t, "the restored mounts", (state) =>
    state.widgets.some((widget) => widget.name === "note"),
  );
  expect(mainLayout(restored)).toEqual(layout);
  await hostStarted(t);
  const settled = await views(t, "the views once the host started", () => true);
  expect(mainLayout(settled)).toEqual(layout);
  const note = settled.widgets.find((widget) => widget.name === "note");
  if (note === undefined) throw new Error("no note");
  expect(await (await get(t, widgetPath(t, note))).text()).toContain('jsx("p"');
});

// spec: DMN-1350
test("a restored live manifest goes when the declared views changed while the daemon was down", async () => {
  const t = await started(PINGED);
  await views(t, "the declared view", (state) => hasView(state, "main"));
  await call(t, "views.mount", { workspaceId: t.id, id: "pr-1", widget: "omfp:web", place: "end" });
  await views(t, "the mount", (state) => JSON.stringify(state.manifest).includes("pr-1"));
  // Editing an init file changes nothing until a reload, here the restart.
  writeFileSync(
    join(t.folder, ".omfp", "init.ts"),
    INIT.replace('title: "Main"', 'title: "Main 2"').replace(
      "export default function apply(ctx) {",
      'export default function apply(ctx) {\n  ctx.methods.define("ping", () => "pong");',
    ),
  );
  await t.restart();
  await hostStarted(t);
  const state = await views(t, "the declared views", (state) => !JSON.stringify(state.manifest).includes("pr-1"));
  expect(state.manifest).toEqual({
    views: { main: { title: "Main 2", layout: ["row", {}, "omfp:chat", "./widgets/clock"] } },
  });
  // Dropped for good: the next restart does not bring it back either.
  await t.restart();
  await hostStarted(t);
  expect(JSON.stringify((await views(t, "the views", () => true)).manifest)).not.toContain("pr-1");
});

// spec: PRT-457
test("views.reset drops the live changes and their stored copy, mount code included", async () => {
  const t = await started(PINGED);
  await views(t, "the declared view", (state) => hasView(state, "main"));
  await call(t, "views.mount", {
    workspaceId: t.id,
    id: "note",
    code: "export default () => <p>note</p>;\n",
    place: "end",
  });
  await views(t, "the mount", (state) => state.widgets.some((widget) => widget.name === "note"));
  expect(await call(t, "views.reset", { workspaceId: t.id })).toEqual({});
  const reset = await views(t, "the declared views", (state) =>
    state.widgets.every((widget) => widget.name !== "note"),
  );
  expect(mainLayout(reset)).toEqual(["row", {}, "omfp:chat", "./widgets/clock"]);
  expect(existsSync(join(t.test.dataDir, "mounts", t.id))).toBe(false);
  await expect(call(t, "views.reset", { workspaceId: "nope" })).rejects.toThrow();
  await t.restart();
  await hostStarted(t);
  const state = await views(t, "the views", () => true);
  expect(mainLayout(state)).toEqual(["row", {}, "omfp:chat", "./widgets/clock"]);
  expect(state.widgets.map((widget) => widget.name)).toEqual(["clock"]);
});

// spec: AGT-395, DMN-1280
test("the topic lists views in declaration order: reorders publish, a mount's new view goes last", async () => {
  const declare = (...ids: string[]) =>
    `export default (ctx) => {\n${ids.map((id) => `  ctx.views.define("${id}", { title: "${id}", layout: "omfp:chat" });`).join("\n")}\n};\n`;
  const t = await started(
    { ".omfp/init.ts": declare("notes", "tasks", "logs") },
    { userInit: { "init.ts": declare("default", "review") } },
  );
  const ids = (state: ViewsState) => Object.keys((state.manifest as { views: Record<string, unknown> }).views);
  const first = await views(t, "the declared views", (state) => hasView(state, "logs"));
  expect(ids(first)).toEqual(["default", "review", "notes", "tasks", "logs"]);
  // The same views in another order are a new manifest, and `expected` tells the two orders apart.
  writeFiles(t.folder, { ".omfp/init.ts": declare("logs", "tasks", "notes") });
  await call(t, "workspaces.reload_init", { workspaceId: t.id });
  const reordered = await views(t, "the new order", (state) => ids(state).join() !== ids(first).join());
  expect(ids(reordered)).toEqual(["default", "review", "logs", "tasks", "notes"]);
  await expect(
    call(t, "views.set", { workspaceId: t.id, manifest: reordered.manifest, expected: first.manifest }),
  ).rejects.toThrow("no longer are the expected manifest");
  // A live view made by a mount comes after the declared ones.
  await call(t, "views.mount", { workspaceId: t.id, id: "dash", widget: "omfp:chat", view: "dash" });
  const mounted = await views(t, "the mount's view", (state) => hasView(state, "dash"));
  expect(ids(mounted)).toEqual(["default", "review", "logs", "tasks", "notes", "dash"]);
});

// spec: DMN-086
test("widgets.state_set stores useStored values in the daemon and the topic", async () => {
  const t = await started(WORKSPACE);
  await views(t, "the topic", () => true);
  await call(t, "widgets.state_set", { workspaceId: t.id, instance: "clock", key: "zone", value: { tz: "UTC" } });
  await views(t, "the stored value", (state) => state.stored.clock?.zone !== undefined);
  await call(t, "widgets.state_set", { workspaceId: t.id, instance: "clock", key: "zone", value: null });
  const state = await views(t, "the removed value", (state) => state.stored.clock === undefined);
  expect(state.stored).toEqual({});
  await expect(
    call(t, "widgets.state_set", { workspaceId: t.id, instance: "clock", key: "big", value: "x".repeat(300_000) }),
  ).rejects.toThrow("at most");
  // Removing the workspace deletes its state.
  await call(t, "widgets.state_set", { workspaceId: t.id, instance: "clock", key: "kept", value: 1 });
  await call(t, "workspaces.remove", { workspaceId: t.id });
  const db = new Database(join(t.test.dataDir, "omfp.sqlite"), { readonly: true });
  try {
    expect(db.query("SELECT COUNT(*) AS n FROM widget_state").get()).toEqual({ n: 0 });
  } finally {
    db.close();
  }
});

// spec: PRT-225
test("widgets.compile compiles a card's one-file widget and refuses other imports with a position", async () => {
  const t = await started(WORKSPACE);
  const compiled = (await call(t, "widgets.compile", { code: "export default () => <b>card</b>;\n" })) as {
    module: string;
  };
  expect(compiled.module).toContain('from "react/jsx-runtime"');
  await expect(call(t, "widgets.compile", { code: 'import "./x.ts";\nexport default 1;\n' })).rejects.toThrow(
    /^card\.tsx:1:8: cannot import "\.\/x\.ts": a card is one file/,
  );
});

// spec: DMN-973
test("names an import-map module lacks are refused only in real imports, comments between names allowed", async () => {
  const t = await started(WORKSPACE, {
    bundle: { "widget-exports.json": JSON.stringify({ react: ["useState", "useEffect"] }) },
  });
  const compile = (code: string) => call(t, "widgets.compile", { code }) as Promise<{ module: string }>;
  const between = await compile(
    'import { useState, /* note */ useEffect } from "react";\nexport default () => (useEffect, useState, null);\n',
  );
  expect(between.module).toContain("useEffect");
  await compile(
    '// import { nope } from "react"\nconst s = \'import { nope } from "react"\';\nexport default () => s;\n',
  );
  const docs = await compile('const docs = `\nimport { imaginary } from "react";\n`;\nexport default () => docs;\n');
  expect(docs.module).toContain("imaginary");
  await expect(
    compile('// import { nope } from "react"\nimport { /* a */ nope } from "react";\nexport default () => nope;\n'),
  ).rejects.toThrow(/^card\.tsx:2:18: react has no export named nope \(/);
  await expect(compile('import D from "react";\nexport default () => D;\n')).rejects.toThrow(
    /^card\.tsx:1:8: react has no default export \(/,
  );
});

// spec: DMN-981
test("widgets.copy copies a built-in into .omfp/widgets as a live widget", async () => {
  const t = await started(WORKSPACE, {
    bundle: { "builtin-widgets/header/index.tsx": "export default () => <h1>omfp</h1>;\n" },
  });
  await views(t, "the topic", (state) => state.widgets.length === 1);
  expect(await call(t, "widgets.copy", { workspaceId: t.id, widget: "omfp:header", name: "top" })).toEqual({
    name: "top",
  });
  expect(readFileSync(join(t.folder, ".omfp", "widgets", "top", "index.tsx"), "utf8")).toContain("omfp");
  await views(t, "the copy", (state) => state.widgets.some((widget) => widget.name === "top"));
  await expect(call(t, "widgets.copy", { workspaceId: t.id, widget: "omfp:header", name: "top" })).rejects.toThrow(
    "already has a widget top",
  );
});

// spec: DMN-981
test("widgets.copy of a declared widget keeps its entry's file name, not another index module of its folder", async () => {
  const t = await started({
    ".omfp/init.ts": 'export default (ctx) => { ctx.widgets.define("card", "../ui/card/Widget.tsx"); };\n',
    "ui/card/Widget.tsx": "export default () => <p>card</p>;\n",
    "ui/card/index.tsx": "export default () => <p>unrelated</p>;\n",
  });
  await views(t, "the widget", (state) => state.widgets.length === 1);
  expect(await call(t, "widgets.copy", { workspaceId: t.id, widget: "omfp:card", name: "copy" })).toEqual({
    name: "copy",
  });
  const entry = join(t.folder, ".omfp", "widgets", "copy", "Widget.tsx").slice(1);
  const state = await views(t, "the copy", (state) => state.widgets.some((widget) => widget.name === "copy"));
  expect(state.widgets.find((widget) => widget.name === "copy")).toMatchObject({ entry });
});

// spec: PRT-331
test("workspace.call reaches a method the workspace's init.ts defines", async () => {
  const t = await started({
    ".omfp/init.ts": 'export default (ctx) => { ctx.methods.define("hello", ({ name }) => "hello " + name); };\n',
  });
  // The call waits for the workspace's host to have loaded the file.
  expect(await t.client.call("workspace.call", { workspaceId: t.id, method: "hello", params: { name: "ada" } })).toBe(
    "hello ada",
  );
  await expect(t.client.call("workspace.call", { workspaceId: t.id, method: "nope" })).rejects.toThrow(
    "defines no method `nope`",
  );
});

// spec: DMN-986
test("shell slots ride in the manifest: a widget reference as it is, a module path as the widget shell.<slot>", async () => {
  const t = await started({
    ".omfp/init.ts":
      'export default (ctx) => { ctx.shell.slot("left", "../ui/left.tsx"); ctx.shell.slot("modeLine", "omfp:mode"); };\n',
    "ui/left.tsx": "export default () => <nav>repos</nav>;\n",
  });
  const state = await views(t, "the slots", (state) => state.widgets.length === 1);
  expect(state.manifest).toMatchObject({
    default: "default",
    shell: { left: "./widgets/shell.left", modeLine: "omfp:mode" },
  });
  const left = state.widgets[0];
  expect(left).toMatchObject({ name: "shell.left", entry: join(t.folder, "ui", "left.tsx").slice(1) });
  if (left === undefined) throw new Error("no slot widget");
  expect(await (await get(t, widgetPath(t, left))).text()).toContain('jsx("nav"');
});
