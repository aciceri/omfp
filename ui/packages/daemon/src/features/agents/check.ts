/**
 * `workspaces.check` (AGT-342, AGT-485, DMN-1430..DMN-1433): what an agent runs after changing a workspace's init files or widgets, since
 * editing them does nothing until a reload. Three parts, in one text report:
 *
 * 1. Type-check (AGT-485): one `tsc --noEmit` program over the user's init file and the workspace's `.omfp/init.ts`
 *    (with what they import), `@omfp/daemon/workspace` pointed at this daemon's API, and over the window's modules:
 *    the widgets and window modules the init files declare (in the dry run's registry and the live one), the shell
 *    slots' modules and the live widgets (`views.mount` code, `widgets.copy`), with what they import from their folder,
 *    `omfp/sdk` and `omfp/kit` pointed at the app's and the kit's sources installed with the daemon, `react`,
 *    `react/jsx-runtime` and `react-dom` at the `@types/react` and `@types/react-dom` installed with it. Modules of
 *    omfp's own packages (the default flavor's widgets) are left out; only errors in the workspace's folder, the init
 *    files' folders and the checked modules' folders are reported. Skipped, saying so, when TypeScript is not
 *    installed next to the daemon.
 * 2. Dry run: the init files loaded fresh in a throwaway workspace host (its own worker and cache, never restarted,
 *    terminated after loading), so a throw or a bad declaration shows without touching the live host: what failed to
 *    load and what the files declare. The dry run's `kernel.call` is refused.
 * 3. Widgets: every widget the live registry declares, then the live widgets (`views.mount` code, named by their mount
 *    id, and `widgets.copy`), rendered out of sight through `windows.check_widget` (DMN-1431..DMN-1433).
 *    Without a window showing the workspace, skip any remaining renders once (AGT-522, AGT-523).
 *
 * The kit's stylesheet imports type-check through its `css.d.ts`, which its entry references (DMN-1430).
 */

import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { WidgetChecked } from "@omfp/protocol";
import {
  KernelMethodsForHosts,
  type Registry,
  type WorkspaceInit,
  WorkspaceNotices,
  type WorkspaceReady,
} from "../../contracts.ts";
import type { CallContext, KernelContext } from "../../kernel/context.ts";
import { parseRegistry, type WorkspaceRuntime } from "../../kernel/workspaces.ts";
import { RpcFailure } from "../../rpc.ts";
import { Host } from "../../supervisor.ts";
import { hubOf } from "../views/hub.ts";
import { windowReportsOf } from "../views/windows.ts";

/** How long the type-check may take. */
const TYPECHECK_MS = 60_000;
/** How long a window may take to render one widget out of sight. */
const RENDER_MS = 10_000;
const RENDER_SKIPPED = "Render skipped: no window shows this workspace.";

/** The init files a workspace host loads, in load order. */
function initFiles(k: KernelContext, workspace: WorkspaceRuntime): string[] {
  const workspaceInit = join(workspace.path, ".omfp", "init.ts");
  return [k.paths.userInit, workspaceInit].filter((file): file is string => file !== undefined && existsSync(file));
}

/** Runs the check of `workspace` for `call`. */
export async function checkWorkspace(
  k: KernelContext,
  workspace: WorkspaceRuntime,
  call: CallContext,
): Promise<string> {
  const files = initFiles(k, workspace);
  const sections = [`# Check of workspace ${workspace.name} (${workspace.path})`, ""];
  // The dry run runs first, so the type-check covers the widgets the init files declare now; its section comes first.
  const dry = files.length === 0 ? undefined : await dryRun(k, workspace);
  const modules = windowModules(k, workspace, dry?.registry);
  if (files.length === 0) {
    sections.push(
      `No init file: neither ${join(workspace.path, ".omfp", "init.ts")} nor the user's init file exists.`,
      "",
    );
  }
  if (files.length > 0 || modules.length > 0) {
    sections.push("## Type-check", "", await typecheck(files, modules, workspace.path), "");
  }
  if (dry !== undefined) sections.push("## Dry run", "", dry.report, "");
  sections.push("## Widgets", "", await renderWidgets(k, workspace, call), "");
  return sections.join("\n");
}

/** The `tsc` binary installed next to the daemon; `undefined` without one. */
function tscBinary(): string | undefined {
  try {
    const manifest = fileURLToPath(import.meta.resolve("typescript/package.json"));
    const binary = join(dirname(manifest), "bin", "tsc");
    return existsSync(binary) ? binary : undefined;
  } catch {
    return undefined;
  }
}

/** The folder of omfp's own packages (`ui/packages`), installed with the daemon. */
const PACKAGES = fileURLToPath(new URL("../../../../", import.meta.url));

/** Extensions `tsc` checks; a widget in JavaScript is left out. */
const TYPED: Record<string, true> = { ".ts": true, ".tsx": true, ".mts": true };

/**
 * The window's modules of the workspace to type-check: the widgets, window modules and shell slot modules the dry run's
 * `declared` registry and the live one name, the live widgets, and the user host's; each once, existing TypeScript
 * files only, none of omfp's own packages.
 */
function windowModules(k: KernelContext, workspace: WorkspaceRuntime, declared: Registry | undefined): string[] {
  const paths = (registry: Registry) => [
    ...registry.widgets.map(({ path }) => path),
    ...registry.windowModules.map(({ path }) => path),
    ...registry.slots.map(({ ref }) => ref).filter((ref) => isAbsolute(ref)),
  ];
  const all = [
    ...(declared === undefined ? [] : paths(declared)),
    ...hubOf(k)
      .widgets(workspace)
      .map(({ file }) => file),
    ...workspace.registry.windowModules.map(({ path }) => path),
    ...paths(k.user.registry),
  ];
  return [...new Set(all)]
    .filter((file) => TYPED[extname(file)] === true && existsSync(file) && !file.startsWith(PACKAGES))
    .sort();
}

/** The declarations of `name` installed next to the daemon (its real folder); `undefined` without them. */
function installed(name: string): string | undefined {
  try {
    return realpathSync(dirname(fileURLToPath(import.meta.resolve(`${name}/package.json`))));
  } catch {
    return undefined;
  }
}

/** `paths` resolving the window's import map (AGT-012) to declarations installed with the daemon. */
function importMapPaths(): Record<string, string[]> {
  const react = installed("@types/react");
  const reactDom = installed("@types/react-dom");
  return {
    "omfp/sdk": [join(PACKAGES, "app", "src", "sdk", "index.ts")],
    "omfp/kit": [join(PACKAGES, "kit", "src", "index.ts")],
    ...(react === undefined ? {} : { react: [join(react, "index.d.ts")], "react/*": [join(react, "*")] }),
    ...(reactDom === undefined
      ? {}
      : { "react-dom": [join(reactDom, "index.d.ts")], "react-dom/*": [join(reactDom, "*")] }),
  };
}

/** `typeRoots` and `types` giving the init files Bun's globals; none without `@types/bun` next to the daemon. */
function bunTypes(): { typeRoots?: string[]; types: string[] } {
  try {
    const manifest = fileURLToPath(import.meta.resolve("@types/bun/package.json"));
    return { typeRoots: [dirname(dirname(manifest))], types: ["bun"] };
  } catch {
    return { types: [] };
  }
}

/**
 * `tsc --noEmit` over the init `files` and the window's `modules` in one program, run in `folder` so paths print
 * relative to it: everything it printed, unfiltered, and its exit status; `undefined` without TypeScript next to the
 * daemon. The kit's types declare its stylesheet imports (`omfp/kit`'s `css.d.ts`), so its sources check clean here.
 */
export async function runTypecheck(
  files: string[],
  modules: string[],
  folder: string,
): Promise<{ output: string; exit: number } | undefined> {
  const tsc = tscBinary();
  if (tsc === undefined) return undefined;
  const api = fileURLToPath(new URL("../../workspace/api.ts", import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), "omfp-check-"));
  try {
    const config = join(dir, "tsconfig.json");
    writeFileSync(
      config,
      JSON.stringify({
        compilerOptions: {
          target: "ES2023",
          lib: ["ES2023", "DOM", "DOM.Iterable"],
          module: "Preserve",
          moduleResolution: "bundler",
          // Bun's globals, from the `@types/bun` installed next to the daemon, when there is one.
          ...bunTypes(),
          strict: true,
          noEmit: true,
          skipLibCheck: true,
          allowImportingTsExtensions: true,
          verbatimModuleSyntax: true,
          jsx: "react-jsx",
          paths: {
            "@omfp/daemon/workspace": [api],
            "@omfp/*": [join(PACKAGES, "*", "src", "index.ts")],
            // The window's import map, for widgets and window modules.
            ...importMapPaths(),
          },
        },
        files: [...files, ...modules],
      }),
    );
    // `tsc` is a Node script: Bun runs it, with no `node` needed on the PATH.
    const child = Bun.spawn([process.execPath, tsc, "--noEmit", "--pretty", "false", "-p", config], {
      cwd: folder,
      stdout: "pipe",
      stderr: "pipe",
      timeout: TYPECHECK_MS,
      // In a `bun build --compile` binary, `process.execPath` is the daemon: this makes it Bun again.
      env: { ...process.env, BUN_BE_BUN: "1" },
    });
    const [output, errors] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
    return { output: `${output}\n${errors}`, exit: await child.exited };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * The type-check's section: the errors of {@link runTypecheck} in the workspace's folder or the checked files' folders,
 * else a line saying so.
 */
async function typecheck(files: string[], modules: string[], folder: string): Promise<string> {
  const run = await runTypecheck(files, modules, folder);
  if (run === undefined) return "Skipped: TypeScript is not installed with this omfp daemon.";
  const { output, exit } = run;
  const roots = [folder, ...[...files, ...modules].map((file) => dirname(file))].map((root) => root + sep);
  // An error of ours with the indented lines that go on with its message; a file outside the workspace folder (a
  // live widget, the user's init file) by its absolute path.
  const lines: string[] = [];
  let kept = false;
  for (const line of output.split("\n")) {
    const file = /^(.+?)\(\d+,\d+\): /.exec(line)?.[1];
    if (file === undefined) {
      if (kept && line.startsWith(" ")) lines.push(line);
      else kept = false;
      continue;
    }
    const path = resolve(folder, file);
    kept = roots.some((root) => path.startsWith(root));
    if (kept) lines.push(path.startsWith(folder + sep) ? line : path + line.slice(file.length));
  }
  if (lines.length > 0) return lines.join("\n");
  // A failure that names no file of ours (the compiler could not run, a broken configuration) is reported as is.
  const failure = output.split("\n").filter((line) => /error/i.test(line) && !/\(\d+,\d+\): /.test(line));
  return exit !== 0 && failure.length > 0
    ? `The type-check could not run:\n${failure.join("\n")}`
    : modules.length === 0
      ? "No type errors in the init files."
      : `No type errors in the init files and the ${modules.length} widget and window module${modules.length === 1 ? "" : "s"}.`;
}

/** Loads the init files in a throwaway workspace host: what failed and what they declare, and their registry. */
async function dryRun(
  k: KernelContext,
  workspace: WorkspaceRuntime,
): Promise<{ report: string; registry: Registry | undefined }> {
  // Throwaway: its plugins' data goes with it.
  const dir = mkdtempSync(join(k.paths.dataDir, "check-"));
  const deadlineMs = k.options.timing?.deadlineMs ?? 30_000;
  const init: WorkspaceInit = {
    workspaceId: workspace.id,
    path: workspace.path,
    ...(k.paths.userInit === undefined ? {} : { userInit: k.paths.userInit }),
    cacheDir: join(dir, "cache"),
    pluginsDir: join(dir, "plugins"),
    evalTimeoutMs: Math.max(1, Math.floor(deadlineMs / 2)),
  };
  let registry: Registry | undefined;
  let ready: WorkspaceReady | undefined;
  const host = new Host(
    {
      name: `check/${workspace.id}`,
      entry: k.options.workspaceHost ?? new URL("../../hosts/workspace.ts", import.meta.url),
      init,
      deadlineMs,
      heartbeatMs: k.options.timing?.heartbeatMs ?? 5_000,
      maxRestarts: 0,
      restartWindowMs: 60_000,
    },
    {
      attach(endpoint) {
        endpoint.onNotice(WorkspaceNotices.registry, (payload) => {
          registry = parseRegistry(payload);
        });
        endpoint.handle(KernelMethodsForHosts.call, () => {
          throw new RpcFailure("bad_request", "a dry run of the init files cannot call omfp's methods");
        });
      },
      started(value) {
        ready = value as WorkspaceReady;
      },
    },
  );
  try {
    await host.start();
  } catch (error) {
    return {
      report: `The init files did not load: ${error instanceof Error ? error.message : String(error)}`,
      registry: undefined,
    };
  } finally {
    host.stop();
    rmSync(dir, { recursive: true, force: true });
  }
  const lines: string[] = [];
  for (const file of ready?.loaded ?? []) lines.push(`- loaded ${file}`);
  for (const { file, message } of ready?.errors ?? []) lines.push(`- FAILED ${file}: ${message}`);
  if (registry !== undefined) lines.push("", ...describeRegistry(registry));
  return { report: lines.join("\n"), registry };
}

/** What a registry declares, one line per kind. */
function describeRegistry(registry: Registry): string[] {
  const list = (names: string[]) => (names.length === 0 ? "none" : names.join(", "));
  return [
    "Declared:",
    `- methods: ${list(registry.methods.map((entry) => entry.name))}`,
    `- views: ${list(registry.views.map((entry) => `${entry.id} "${entry.title}"`))}`,
    `- widgets: ${list(registry.widgets.map((entry) => `${entry.name} (${entry.path})`))}`,
    `- keys: ${list(registry.keys.map((entry) => `${entry.keys} → ${entry.command}`))}`,
    `- jobs: ${list(registry.jobs.map((entry) => entry.name))}`,
    `- window modules: ${list(registry.windowModules.map((entry) => entry.path))}`,
    `- slots: ${list(registry.slots.map((entry) => `${entry.name} = ${entry.ref}`))}`,
    `- agents context: ${registry.agents === null ? "none" : JSON.stringify(registry.agents.agentsFiles ?? "self")}`,
    `- agent tools: ${list(registry.tools.map((entry) => entry.name))}`,
    `- tool hooks: ${registry.toolHooks.length}`,
  ];
}

/** A widget to render out of sight: its name and how the report names it. */
interface Rendered {
  name: string;
  label: string;
}

/**
 * The widgets to render: every widget of the live registry, then the live ones over it (DMN-1431): a `views.mount`
 * code mount named by its mount id, a `widgets.copy` by its name.
 */
function widgetsToRender(k: KernelContext, workspace: WorkspaceRuntime): Rendered[] {
  const hub = hubOf(k);
  const declared = new Set(workspace.registry.widgets.map(({ name }) => name));
  const mounts = join(k.paths.dataDir, "mounts", workspace.id);
  const live = hub
    .widgets(workspace)
    .filter(({ name }) => !declared.has(name) && hub.liveWidget(workspace.id, name) !== undefined)
    .map(({ name, file }) => ({
      name,
      label: file === join(mounts, name, "index.tsx") ? `mount ${name} (views.mount code)` : `live widget ${name}`,
    }));
  return [...workspace.registry.widgets.map(({ name }) => ({ name, label: name })), ...live];
}

/** Every widget of the live registry and every live widget rendered out of sight in the user's window. */
async function renderWidgets(k: KernelContext, workspace: WorkspaceRuntime, call: CallContext): Promise<string> {
  const widgets = widgetsToRender(k, workspace);
  if (widgets.length === 0) {
    return "The live workspace declares no widget and mounts none (reload its init files after changing them: `workspaces.reload_init`).";
  }
  const windows = windowReportsOf(k);
  const lines: string[] = [];
  for (const widget of widgets) {
    if (!windows.hasWorkspaceWindow(workspace.id)) {
      lines.push(RENDER_SKIPPED);
      break;
    }
    try {
      const checked = (await Promise.race([
        k.methods.call("windows.check_widget", { workspaceId: workspace.id, widget: widget.name }, call),
        Bun.sleep(RENDER_MS).then(() => {
          throw new Error(`no answer within ${RENDER_MS / 1000} s`);
        }),
      ])) as WidgetChecked;
      const report = checked.report;
      const problems = [...report.errors, ...report.console.map((line) => `console: ${line}`)];
      lines.push(
        `- ${widget.label}: ${report.state.replaceAll("_", " ")} in window ${checked.windowId}${checked.settled ? "" : " (still loading)"}`,
        ...problems.map((problem) => `  - ${problem.split("\n").join("\n    ")}`),
      );
    } catch (error) {
      // A window that closes with a render in flight rejects its request with not_found.
      if (error instanceof RpcFailure && error.code === "not_found" && !windows.hasWorkspaceWindow(workspace.id)) {
        lines.push(RENDER_SKIPPED);
        break;
      }
      lines.push(`- ${widget.label}: not rendered: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return lines.join("\n");
}
