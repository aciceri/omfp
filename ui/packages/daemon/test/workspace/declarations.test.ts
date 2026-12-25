// The declarations of init files and evals as the kernel sees them: the `workspace.registry` notice with each
// declaration's origin, reloads that leave no duplicate behind, the `tool/before` chain, the runs of `run` jobs and
// the settings each file declares.

import { expect, test } from "bun:test";
import { join } from "node:path";
import type { Registry } from "../../src/contracts.ts";
import { within } from "../kernel/support.ts";
import { rejection, useWorkspaces, type Workspace } from "./harness.ts";

const workspace = useWorkspaces();

const USER_INIT = `
export default (ctx) => {
  ctx.views.define("default", { title: "Mine", layout: ["col", {}, "omfp:header", "omfp:chat"] });
  ctx.keys.bind("spc g r", "view.switch", "review");
  ctx.agents.context({ agentsFiles: "self" });
  ctx.shell.slot("main", "omfp:chat");
  ctx.on("tool/before", (call) => (call.tool === "bash" && call.args.command.startsWith("rm") ? "deny" : undefined));
  ctx.settings({ ui: { skin: "boring" }, agents: { maxDepth: 1 } });
};
`;

const WORKSPACE_INIT = `
export default (ctx) => {
  ctx.views.define("review", { title: "Review", layout: ["row", { sizes: [3, 2] }, "omfp:chat", "changes"] });
  ctx.widgets.define("changes", "../tools/changes.tsx");
  ctx.keys.bindIn("insert", "Ctrl-r", "review.open");
  ctx.jobs.define("cleanup", { schedule: "0 2 * * *", prompt: { text: "Clean up" } });
  ctx.jobs.define("count", {
    async run({ log, signal }) {
      log("one");
      log("two");
      if (signal.aborted) throw new Error("aborted early");
      return 2;
    },
  });
  ctx.jobs.define("forever", { run: ({ signal }) => new Promise((resolve) => signal.addEventListener("abort", resolve)) });
  ctx.window.load("./window.tsx");
  ctx.agents.context({ agentsFiles: ["../docs/AGENTS.md"], prompt: "Be brief." });
  ctx.shell.slot("left", "./ui/left.tsx");
  ctx.mcp.define("tools", { command: "tools-server", args: ["--stdio"], cwd: "./mcp" });
  ctx.on("tool/before", (call) => (call.tool === "bash" ? { ask: "Run " + call.args.command + "?" } : undefined));
  ctx.settings({ agents: { maxDepth: 3 } });
};
`;

async function declared(ws: Workspace): Promise<Registry> {
  ws.write(ws.userInit, USER_INIT);
  ws.write(ws.initFile, WORKSPACE_INIT);
  expect(await ws.start({ userInit: true })).toEqual({ loaded: [ws.userInit, ws.initFile], errors: [] });
  return ws.registry.when((registry) => registry.toolHooks.length === 2);
}

// spec: DMN-1203
test("every declaration reaches the registry with its origin and absolute paths", async () => {
  const ws = workspace();
  const registry = await declared(ws);
  const omfp = join(ws.path, ".omfp");
  expect(registry).toEqual({
    methods: [],
    views: [
      { id: "default", title: "Mine", layout: ["col", {}, "omfp:header", "omfp:chat"], origin: ws.userInit },
      {
        id: "review",
        title: "Review",
        layout: ["row", { sizes: [3, 2] }, "omfp:chat", "changes"],
        origin: ws.initFile,
      },
    ],
    widgets: [{ name: "changes", path: join(ws.path, "tools", "changes.tsx"), origin: ws.initFile }],
    keys: [
      { keys: "Ctrl-r", command: "review.open", mode: "insert", origin: ws.initFile },
      { keys: "spc g r", command: "view.switch", args: ["review"], mode: "normal", origin: ws.userInit },
    ],
    jobs: [
      {
        name: "cleanup",
        job: {
          command: null,
          cwd: null,
          description: null,
          enabled: true,
          missed: "skip",
          prompt: { text: "Clean up", thread: "new" },
          restart: "on-failure",
          schedule: "0 2 * * *",
          trigger: "schedule",
        },
        run: false,
        origin: ws.initFile,
      },
      expect.objectContaining({ name: "count", run: true, origin: ws.initFile }),
      expect.objectContaining({ name: "forever", run: true, origin: ws.initFile }),
    ],
    windowModules: [{ path: join(omfp, "window.tsx"), origin: ws.initFile }],
    agents: { agentsFiles: [join(ws.path, "docs", "AGENTS.md")], prompt: "Be brief.", origin: ws.initFile },
    slots: [
      { name: "left", ref: join(omfp, "ui", "left.tsx"), origin: ws.initFile },
      { name: "main", ref: "omfp:chat", origin: ws.userInit },
    ],
    toolHooks: [{ origin: ws.userInit }, { origin: ws.initFile }],
    mcp: [
      {
        name: "tools",
        config: { command: "tools-server", args: ["--stdio"], cwd: join(omfp, "mcp") },
        origin: ws.initFile,
      },
    ],
    tools: [],
    uris: [],
    readers: [],
    searchProviders: [],
    errors: [],
    settings: [
      { declared: { ui: { skin: "boring" }, agents: { maxDepth: 1 } }, origin: ws.userInit },
      { declared: { agents: { maxDepth: 3 } }, origin: ws.initFile },
    ],
  });
});

test("reloading twice leaves the same registry, without duplicates, and keeps evals", async () => {
  const ws = workspace();
  const first = await declared(ws);
  await ws.eval(`ctx.methods.define("live", () => "still");`, "live");
  await ws.registry.when((registry) => registry.methods.length === 1);
  await ws.reload();
  await ws.reload();
  // The host sends the registry of a load before it answers the reload.
  expect(ws.registry.full).toEqual({ ...first, methods: [{ name: "live", origin: "eval:live" }] });
  expect(await ws.call("live")).toBe("still");
});

// spec: DMN-974, DMN-1280, DMN-1818
test("only complete sets of window declarations cross a workspace reload, even when apply fails", async () => {
  const ws = workspace();
  const declare = (name: string) => `
    ctx.views.define("${name}", { title: "${name}", layout: "omfp:chat" });
    ctx.widgets.define("${name}", "./${name}.tsx");
    ctx.window.load("./${name}.ts");
    ctx.shell.slot("left", "./${name}.tsx");`;
  ws.write(ws.initFile, `export default (ctx) => { ${declare("first")} };`);
  await ws.start();
  const windowOf = ({ views, widgets, windowModules, slots }: Registry) => ({ views, widgets, windowModules, slots });
  const first = await ws.registry.when((entry) => entry.views[0]?.id === "first");
  expect(first).toMatchObject({
    widgets: [{ name: "first" }],
    windowModules: [{ path: join(ws.path, ".omfp/first.ts") }],
    slots: [{ name: "left" }],
  });
  for (const [name, fail] of [
    ["second", false],
    ["failed", true],
  ] as const) {
    const before = ws.registry.full;
    if (!before) throw new Error("The completed init must publish its window before the next reload");
    ws.write(
      ws.initFile,
      `export default async (ctx) => {
      ${declare(name)}
      ctx.methods.define("probe.${name}", () => null);
      await ctx.call("workspaces.list", {});
      ${fail ? 'throw new Error("failed after declaring the window");' : ""}
    };`,
    );
    const reload = ws.reload();
    const pending = await within("the replacement init calling the kernel", ws.kernelCalls.next());
    const partial = await within(
      "the replacement's method",
      ws.registry.when((entry) => entry.methods.some(({ name: id }) => id === `probe.${name}`)),
    );
    pending.answer({ workspaces: [] });
    const result = await reload;
    expect(windowOf(partial)).toEqual(windowOf(before));
    expect(result.errors).toHaveLength(fail ? 1 : 0);
    if (fail) {
      expect(result.errors[0]?.message).toContain("failed after declaring the window");
      expect(ws.registry.full).toMatchObject({ views: [], widgets: [], windowModules: [], slots: [], methods: [] });
    } else {
      expect(ws.registry.full).toMatchObject({
        views: [{ id: name }],
        widgets: [{ name }],
        windowModules: [{ path: join(ws.path, `.omfp/${name}.ts`) }],
        slots: [{ name: "left", ref: join(ws.path, `.omfp/${name}.tsx`) }],
      });
    }
  }
});

test("tool/before hooks are asked user first, then workspace; none deciding allows", async () => {
  const ws = workspace();
  await declared(ws);
  expect(await ws.toolBefore("bash", { command: "rm -rf build" })).toBe("deny");
  expect(await ws.toolBefore("bash", { command: "ls" })).toEqual({ ask: "Run ls?" });
  expect(await ws.toolBefore("read", { path: "a" })).toBe("allow");
});

test("a run job logs, ends with its value, and stops when asked", async () => {
  const ws = workspace();
  await declared(ws);
  expect(await ws.jobRun("count", "r1")).toBeNull();
  expect(await ws.jobs.next()).toEqual({ output: { runId: "r1", text: "one" } });
  expect(await ws.jobs.next()).toEqual({ output: { runId: "r1", text: "two" } });
  expect(await ws.jobs.next()).toEqual({ ended: { runId: "r1", result: "2" } });

  expect(await ws.jobRun("forever", "r2")).toBeNull();
  expect(await ws.jobStop("r2")).toBeNull();
  expect(await ws.jobs.next()).toEqual({ ended: { runId: "r2", error: "aborted" } });

  expect((await rejection(ws.jobRun("cleanup", "r3"))).code).toBe("not_found");
});

// spec: DMN-1452
test("a code run stays addressable by id after its declaration is reloaded", async () => {
  const ws = workspace();
  await declared(ws);
  await ws.jobRun("forever", "r1");
  await ws.reload();
  expect((await rejection(ws.jobRun("forever", "r1"))).code).toBe("conflict");
  expect(await ws.jobStop("r1")).toBeNull();
  expect(await ws.jobs.next()).toEqual({ ended: { runId: "r1", error: "aborted" } });
});

test("a declaration that is not plain data fails its init file, not the host", async () => {
  const ws = workspace();
  ws.write(
    ws.initFile,
    `export default (ctx) => { ctx.views.define("v", { title: "V", layout: ["w", { f() {} }] }); };`,
  );
  const ready = await ws.start();
  expect(ready.errors.map((error) => error.file)).toEqual([ws.initFile]);
  expect(ready.errors[0]?.message).toContain("views.define(v): not plain data");
  expect(await ws.eval("return 1;")).toEqual({ output: "1" });
});

// spec: DMN-1203
// spec: DMN-1204
test("a wrong setting, or a daemon-wide one outside the user's init file, fails its declaring file", async () => {
  const ws = workspace();
  ws.write(ws.userInit, `export default (ctx) => { ctx.settings({ ui: { fontSize: 40 } }); };`);
  ws.write(ws.initFile, `export default (ctx) => { ctx.settings({ ui: { theme: "nord" } }); };`);
  const ready = await ws.start({ userInit: true });
  expect(ready.errors.map(({ file, message }) => [file, message.split("\n")[0]])).toEqual([
    [ws.userInit, expect.stringContaining("settings: `ui.fontSize` must be between 10 and 28 (px)")],
    [
      ws.initFile,
      expect.stringContaining("settings: `ui`, `daemon`, `threads` and `telemetry` apply to the whole daemon"),
    ],
  ]);
  ws.write(ws.initFile, `export default (ctx) => { ctx.settings({ agents: { maxDepth: 9 } }); };`);
  expect((await ws.reload()).errors[1]?.message).toContain("`agents.maxDepth` must be a whole number from 1 to 8");
  expect(await ws.eval(`ctx.settings({ agents: { maxDepth: 2 } }); return 1;`)).toEqual({ output: "1" });
  expect((await rejection(ws.eval(`ctx.settings({ keymap: [] });`))).message).toContain("bind keys with ctx.keys.bind");
});

// spec: DMN-1280
test("views keep declaration order: the user's file, then the workspace's, then evals; a redefinition keeps its place", async () => {
  const ws = workspace();
  const view = (id: string, title: string) => `ctx.views.define("${id}", { title: "${title}", layout: "omfp:chat" });`;
  ws.write(ws.userInit, `export default (ctx) => { ${view("default", "Mine")} ${view("zeta", "Zeta")} };`);
  ws.write(
    ws.initFile,
    `export default (ctx) => { ${view("notes", "Notes")} ${view("default", "Ours")} ${view("tasks", "Tasks")} };`,
  );
  await ws.start({ userInit: true });
  const order = (registry: Registry) => registry.views.map(({ id, title }) => `${id}:${title}`);
  const declared = ["default:Ours", "zeta:Zeta", "notes:Notes", "tasks:Tasks"];
  expect(order(await ws.registry.when((registry) => registry.views.length === 4))).toEqual(declared);
  // An eval's new view comes last; one it declares again keeps its place.
  await ws.eval(`${view("extra", "Extra")} ${view("zeta", "Live")}`, "live");
  const live = ["default:Ours", "zeta:Live", "notes:Notes", "tasks:Tasks", "extra:Extra"];
  expect(order(await ws.registry.when((registry) => registry.views.length === 5))).toEqual(live);
  // A reload declares the files' views afresh (on top, so the user's `zeta` is live again): the eval's view does not
  // jump ahead of them.
  ws.write(
    ws.initFile,
    `export default (ctx) => { ${view("tasks", "Tasks")} ${view("notes", "Notes")} ${view("default", "Ours")} };`,
  );
  await ws.reload();
  const reordered = ["default:Ours", "zeta:Zeta", "tasks:Tasks", "notes:Notes", "extra:Extra"];
  expect(order(await ws.registry.when((registry) => order(registry).join() === reordered.join()))).toEqual(reordered);
});
