// `workspaces.import` and `settings.import`: a workspace folder and a config folder of the old (Rust) omfp, made in a
// temporary directory, imported into a daemon with the real workspace host; the generated init.ts loads and the
// views, jobs, keys and widgets topics show what the old files held, the old files untouched.

import { afterEach, expect, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type ImportedWorkspace, type ImportReport, INDEX_TOPIC, jobsTopic, viewsTopic } from "@omfp/protocol";
import type { Client } from "../../../client/src/index.ts";
import type { KernelContext } from "../../src/index.ts";
import { RawSocket, resultOf, type TestDaemon, testDaemon, until, client as wsClient } from "../kernel/support.ts";

const WORKSPACE_HOST = new URL("../../src/hosts/workspace.ts", import.meta.url);

const VIEWS = {
  $schema: "omfp://schemas/views.json",
  default: "work",
  views: {
    other: { title: "Other", layout: ["tabs", { id: "main" }, "omfp:chat"] },
    work: {
      title: "Work",
      layout: [
        "row",
        { sizes: [3, 1] },
        ["col", {}, "omfp:header", ["tabs", { id: "main" }, "omfp:chat"]],
        ["tabs", { id: "side" }, ["./widgets/clock", { zone: "UTC" }]],
      ],
    },
  },
  panels: { clock: ["./widgets/clock", { title: "Clock" }] },
};

const KEYMAP = {
  $schema: "omfp://schemas/keymap.json",
  bindings: [
    { keys: "Space T", command: "tests.run" },
    { mode: "insert", keys: "Ctrl-t", command: "view.switch", args: ["other"] },
    { keys: "", command: "broken" },
  ],
};

const JOBS = {
  $schema: "omfp://schemas/jobs.json",
  jobs: {
    nightly: {
      description: "Nightly review",
      trigger: "schedule",
      schedule: "30 4 * * *",
      missed: "run",
      prompt: { text: "Read and follow `.omfp/prompts/nightly.md`.", thread: "reuse" },
    },
    server: { trigger: "service", command: "sleep 1000" },
    build: { command: "make", cwd: "repo-a" },
    paused: { trigger: "schedule", schedule: "0 2 * * *", command: "true", enabled: false },
  },
};

const CLOCK = "export default function Clock({ zone }: { zone?: string }) {\n  return <span>{zone}</span>;\n}\n";
const WINDOW = 'export default function init(omfp) {\n  omfp.bind({ keys: "Space C", command: "ws.clock" });\n}\n';

const OLD_FILES: Record<string, string> = {
  "AGENTS.md": "# Old workspace\n",
  "repo-a/README.md": "a\n",
  ".cargo/config.toml": "[build]\n",
  ".omfp/views.json": JSON.stringify(VIEWS),
  ".omfp/keymap.json": JSON.stringify(KEYMAP),
  ".omfp/jobs.json": JSON.stringify(JOBS),
  ".omfp/prompts/nightly.md": "Review the night.\n",
  ".omfp/prompts/unused.md": "Nobody reads me.\n",
  ".omfp/widgets/clock/index.tsx": CLOCK,
  ".omfp/widgets/clock/.omfp-mount": "Written by views.mount `clock`.\n",
  ".omfp/widgets/notes/readme.txt": "no entry\n",
  ".omfp/init.ts": WINDOW,
  ".omfp/data/state.json": "{}\n",
  ".omfp/drafts/t1.json": "{}\n",
};

interface ImportTest {
  test: TestDaemon;
  k: KernelContext;
  dir: string;
  old: string;
  config: string;
  socket: RawSocket;
  client: Client;
}

const running: ImportTest[] = [];

afterEach(async () => {
  for (const t of running.splice(0)) {
    t.socket.close();
    t.client.close();
    await t.test.stop();
    rmSync(t.dir, { recursive: true, force: true });
  }
});

function writeFiles(dir: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
}

/** Every file below `dir` with its content: what the old folder holds, to check that nothing wrote there. */
function snapshot(dir: string): Record<string, string> {
  const files: Record<string, string> = {};
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name);
    files[path] = entry.isSymbolicLink()
      ? `-> ${readlinkSync(path)}`
      : entry.isFile()
        ? readFileSync(path, "utf8")
        : "/";
  }
  return files;
}

/**
 * A daemon with a workspaces root and a config folder holding `config` (written before it starts), and an old
 * workspace `old/` beside them.
 */
async function started(config: Record<string, string> = {}): Promise<ImportTest> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "omfp-import-")));
  const old = join(dir, "old");
  writeFiles(old, OLD_FILES);
  mkdirSync(join(dir, "elsewhere", "repo-b"), { recursive: true });
  symlinkSync(join(dir, "elsewhere", "repo-b"), join(old, "repo-b"));
  const configDir = join(dir, "config");
  writeFiles(configDir, config);
  let captured: KernelContext | undefined;
  const test = await testDaemon(
    {
      workspaceHost: WORKSPACE_HOST,
      workspaces: [],
      home: join(dir, "home"),
      configDir,
      features: [
        {
          install: (k) => {
            captured = k;
          },
        },
      ],
    },
    { dir } as TestDaemon,
  );
  if (captured === undefined) throw new Error("the probe feature was not installed");
  const socket = await RawSocket.ready(test.daemon);
  const client = wsClient(test.daemon, { name: "import-test" });
  client.subscribe(INDEX_TOPIC);
  const t = { test, k: captured, dir, old, config: configDir, socket, client };
  running.push(t);
  return t;
}

async function importWorkspace(t: ImportTest, params: unknown): Promise<ImportedWorkspace> {
  return resultOf(await t.socket.request("workspaces.import", params)) as ImportedWorkspace;
}

// spec: DMN-1140
// spec: DMN-1141
// spec: DMN-1142
// spec: DMN-1143
// spec: DMN-1144
test("an old workspace becomes a new one whose generated init.ts declares its views, keys, widgets and jobs", async () => {
  const t = await started();
  const before = snapshot(t.old);
  const { workspace, imported, skipped } = await importWorkspace(t, { path: t.old });

  // A new folder under the workspaces root, linking the old visible entries.
  const folder = join(t.dir, "home", "old");
  expect(workspace).toMatchObject({ name: "old", path: folder });
  expect(workspace.folders.map((entry) => entry.name)).toEqual(["repo-a", "repo-b"]);
  expect(readlinkSync(join(folder, "repo-a"))).toBe(join(t.old, "repo-a"));
  expect(readlinkSync(join(folder, "repo-b"))).toBe(join(t.dir, "elsewhere", "repo-b"));
  expect(readlinkSync(join(folder, "AGENTS.md"))).toBe(join(t.old, "AGENTS.md"));
  expect(existsSync(join(folder, ".cargo"))).toBe(false);
  // Copies, never links, of the old .omfp files it uses.
  expect(lstatSync(join(folder, ".omfp", "widgets", "clock", "index.tsx")).isFile()).toBe(true);
  expect(existsSync(join(folder, ".omfp", "widgets", "clock", ".omfp-mount"))).toBe(false);
  expect(readFileSync(join(folder, ".omfp", "prompts", "nightly.md"), "utf8")).toBe("Review the night.\n");
  expect(existsSync(join(folder, ".omfp", "prompts", "unused.md"))).toBe(false);
  expect(readFileSync(join(folder, ".omfp", "window.ts"), "utf8")).toBe(WINDOW);
  for (const left of ["data", "drafts", "views.json", "jobs.json", "keymap.json"]) {
    expect(existsSync(join(folder, ".omfp", left))).toBe(false);
  }

  expect(imported).toEqual(
    expect.arrayContaining([
      `link repo-a/ → ${join(t.old, "repo-a")}`,
      "view work (the old default)",
      "view other",
      "panel clock (in .omfp/panels.ts)",
      "key Space T → tests.run",
      "key insert Ctrl-t → view.switch",
      "widget clock (1 file copied, made by an agent's mount)",
      "job nightly (schedule, disabled)",
      "job server (service, disabled)",
      "job build (manual)",
      "job paused (schedule, disabled)",
      "prompt .omfp/prompts/nightly.md (named by job nightly)",
      ".omfp/init.ts (window code, as .omfp/window.ts, loaded)",
    ]),
  );
  expect(skipped).toEqual(
    expect.arrayContaining([
      ".cargo (hidden: not linked)",
      ".omfp/data/ (the old daemon's state)",
      ".omfp/drafts/ (the old window's drafts)",
      ".omfp/prompts/unused.md (named by no job)",
      "widget notes (copied, but it has no index.tsx, index.ts, index.jsx or index.js to declare)",
      "the old default view work (omfp-next opens other first: rename a view to default to choose)",
      'key binding {"keys":"","command":"broken"} (not { keys, command, mode?, args? })',
    ]),
  );

  // The views topic: the views (the old default first), the keys and the widget.
  t.client.subscribe(viewsTopic(workspace.id));
  t.client.subscribe(jobsTopic(workspace.id));
  await until(t.client, "the imported views", (model) => {
    const manifest = model.views.get(workspace.id)?.manifest as { views?: Record<string, unknown> } | undefined;
    return manifest?.views?.other !== undefined && (model.views.get(workspace.id)?.widgets.length ?? 0) === 1;
  });
  const views = t.client.model.views.get(workspace.id);
  const manifest = views?.manifest as { default?: string; views: Record<string, { title: string; layout: unknown }> };
  expect(Object.keys(manifest.views).sort()).toEqual(["other", "work"]);
  expect(manifest.views.work).toEqual(VIEWS.views.work);
  expect(views?.widgets.map((widget) => widget.name)).toEqual(["clock"]);
  // The workspace host keeps its bindings by mode and keys.
  expect(views?.keymap).toEqual([
    { keys: "Ctrl-t", command: "view.switch", args: ["other"], mode: "insert" },
    { keys: "Space T", command: "tests.run", mode: "normal" },
  ]);

  // The jobs topic: every scheduled job and service disabled, the manual one as it was.
  await until(t.client, "the imported jobs", (model) => model.workspaceJobs.get(workspace.id)?.state.jobs.length === 4);
  const jobs = t.client.model.workspaceJobs.get(workspace.id)?.state;
  expect(jobs?.error ?? null).toBeNull();
  const job = (name: string) => jobs?.jobs.find((entry) => entry.name === name);
  expect(job("nightly")).toMatchObject({
    status: "disabled",
    job: {
      enabled: false,
      trigger: "schedule",
      schedule: "30 4 * * *",
      missed: "run",
      description: "Nightly review",
      prompt: { text: "Read and follow `.omfp/prompts/nightly.md`.", thread: "reuse" },
    },
  });
  expect(job("server")).toMatchObject({ status: "disabled", job: { trigger: "service", restart: "always" } });
  expect(job("paused")).toMatchObject({ status: "disabled", job: { enabled: false } });
  expect(job("build")).toMatchObject({ status: "idle", job: { enabled: true, command: "make", cwd: "repo-a" } });

  // The init file loaded cleanly, with the old window code and the panels as window modules.
  const registry = t.k.workspaces.require(workspace.id).registry;
  expect(registry.errors).toEqual([]);
  expect(registry.windowModules.map((entry) => entry.path).sort()).toEqual([
    join(folder, ".omfp", "panels.ts"),
    join(folder, ".omfp", "window.ts"),
  ]);
  const init = readFileSync(join(folder, ".omfp", "init.ts"), "utf8");
  expect(init).toContain("// Disabled on import: the old omfp still runs it on its schedule `30 4 * * *`.");
  expect(init).toContain("// Disabled on import: the old omfp keeps this service running.");

  // The old folder is only read.
  expect(snapshot(t.old)).toEqual(before);
});

// spec: DMN-1140
test("a named import takes the name; a taken name is a conflict and leaves no folder", async () => {
  const t = await started();
  const { workspace } = await importWorkspace(t, { path: t.old, name: "Night Shift" });
  expect(workspace).toMatchObject({ name: "Night Shift", path: join(t.dir, "home", "night-shift") });
  const again = await t.socket.request("workspaces.import", { path: t.old, name: "Night Shift" });
  expect(again.ok ? undefined : again.error.code).toBe("conflict");
  expect(readdirSync(join(t.dir, "home"))).toEqual(["night-shift"]);
  const missing = await t.socket.request("workspaces.import", { path: join(t.dir, "nowhere") });
  expect(missing.ok ? undefined : missing.error.code).toBe("bad_request");
});

// spec: DMN-1143
test("old window code importing files the import did not copy is copied with its load commented out", async () => {
  const t = await started();
  writeFileSync(join(t.old, ".omfp", "init.ts"), `import { helper } from "./lib/helper.ts";\n${WINDOW}`);
  const { workspace, skipped } = await importWorkspace(t, { path: t.old });
  expect(skipped).toContain(
    ".omfp/init.ts's load (copied as .omfp/window.ts, but it imports ./lib/helper.ts: its load is commented out)",
  );
  const init = readFileSync(join(workspace.path, ".omfp", "init.ts"), "utf8");
  expect(init).toContain('// ctx.window.load("./window.ts");');
  t.client.subscribe(viewsTopic(workspace.id));
  await until(t.client, "the imported views", (model) => model.views.get(workspace.id)?.widgets.length === 1);
  const registry = t.k.workspaces.require(workspace.id).registry;
  expect(registry.errors).toEqual([]);
  expect(registry.windowModules.map((entry) => entry.path)).toEqual([join(workspace.path, ".omfp", "panels.ts")]);
});

// spec: DMN-1146
test("only a window imports: an agent or a workspace's code is unauthorized", async () => {
  const t = await started();
  for (const principal of [
    { kind: "agent", threadId: "t1" },
    { kind: "workspace", workspaceId: "w1" },
  ] as const) {
    const call = { client: "probe", connection: null, principal };
    for (const [method, params] of [
      ["workspaces.import", { path: t.old }],
      ["settings.import", { from: t.old }],
    ] as const) {
      await expect(t.k.methods.call(method, params, call)).rejects.toMatchObject({ code: "unauthorized" });
    }
  }
  expect(readdirSync(join(t.dir, "home"))).toEqual([]);
});

// spec: DMN-1145
test("settings.import copies the old [ui], [keymap] and theme.css where this daemon has none", async () => {
  const t = await started({ "config.toml": '[ui]\nskin = "crush"\n\n[keymap]\n"g g" = "nav.top"\n' });
  const from = join(t.dir, "old-config");
  writeFiles(from, {
    "config.toml": [
      "[daemon]",
      "max_processes = 64",
      "",
      "[ui]",
      'density = "compact"',
      'theme = "matugen"',
      'skin = "boring"',
      'wobble = "yes"',
      "",
      "[ui.fonts]",
      'code = "Iosevka"',
      "",
      "[keymap]",
      '"Space x" = "thread.archive"',
      '"g g" = "nav.first"',
      "",
      "[keymap.insert]",
      '"Ctrl-k" = "composer.kill"',
      "",
    ].join("\n"),
    "theme.css": ":root { --omfp-primary: #2c4a56; }\n",
  });
  const before = snapshot(from);

  const report = resultOf(await t.socket.request("settings.import", { from })) as ImportReport;
  expect(report.imported).toEqual([
    '[ui] density = "compact"',
    '[ui] theme = "matugen"',
    '[ui] fonts = {"code":"Iosevka"}',
    "[keymap] Space x → thread.archive",
    "[keymap.insert] Ctrl-k → composer.kill",
    "theme.css",
  ]);
  expect(report.skipped).toEqual([
    "[daemon] (the old daemon's own)",
    "[ui] skin (set here already)",
    "[ui] wobble (unknown key `ui.wobble`)",
    "[keymap] g g (bound here already)",
  ]);
  const settings = resultOf(await t.socket.request("settings.get", {})) as {
    ui: Record<string, unknown>;
    keymap: unknown[];
  };
  expect(settings.ui).toEqual({ skin: "crush", density: "compact", theme: "matugen", fonts: { code: "Iosevka" } });
  expect(settings.keymap).toEqual([
    { mode: "normal", keys: "g g", command: "nav.top" },
    { mode: "normal", keys: "Space x", command: "thread.archive" },
    { mode: "insert", keys: "Ctrl-k", command: "composer.kill" },
  ]);
  expect(readFileSync(join(t.config, "theme.css"), "utf8")).toBe(":root { --omfp-primary: #2c4a56; }\n");

  // Again: everything is there now, nothing changes.
  const again = resultOf(await t.socket.request("settings.import", { from })) as ImportReport;
  expect(again.imported).toEqual([]);
  expect(again.skipped).toContain("theme.css (this daemon has one already)");
  expect(snapshot(from)).toEqual(before);
});
