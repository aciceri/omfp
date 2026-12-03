/**
 * `workspaces.check` (AGT-342): what an agent runs after changing a workspace's init files or widgets, since
 * editing them does nothing until a reload. Three parts, in one text report:
 *
 * 1. Type-check: the user's init file and the workspace's `.omfp/init.ts` (with what they import) under `tsc --noEmit`,
 *    `@omfp/daemon/workspace` pointed at this daemon's API; only errors in the workspace's or the user's files are
 *    reported. Skipped, saying so, when TypeScript is not installed next to the daemon.
 * 2. Dry run: the init files loaded fresh in a throwaway workspace host (its own worker and cache, never restarted,
 *    terminated after loading), so a throw or a bad declaration shows without touching the live host: what failed to
 *    load and what the files declare. The dry run's `kernel.call` is refused.
 * 3. Widgets: every widget the live registry declares, rendered out of sight in the user's most recently focused
 *    window (`windows.check_widget`), when a window is open.
 */

import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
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
import type { WorkspaceRuntime } from "../../kernel/workspaces.ts";
import { RpcFailure } from "../../rpc.ts";
import { Host } from "../../supervisor.ts";

/** How long the type-check may take. */
const TYPECHECK_MS = 60_000;
/** How long a window may take to render one widget out of sight. */
const RENDER_MS = 10_000;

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
  if (files.length === 0) {
    sections.push(
      `No init file: neither ${join(workspace.path, ".omfp", "init.ts")} nor the user's init file exists.`,
      "",
    );
  } else {
    sections.push("## Type-check", "", await typecheck(files, workspace.path), "");
    sections.push("## Dry run", "", await dryRun(k, workspace), "");
  }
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
 * `tsc --noEmit` over `files`, run in the workspace folder so paths print relative to it; the errors in the workspace's
 * folder or the init files' folders, else a line saying so.
 */
async function typecheck(files: string[], folder: string): Promise<string> {
  const tsc = tscBinary();
  if (tsc === undefined) return "Skipped: TypeScript is not installed with this omfp daemon.";
  const api = fileURLToPath(new URL("../../workspace/api.ts", import.meta.url));
  const packages = fileURLToPath(new URL("../../../../", import.meta.url));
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
            "@omfp/*": [join(packages, "*", "src", "index.ts")],
          },
        },
        files,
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
    const exit = await child.exited;
    const roots = [folder, ...files.map((file) => dirname(file))].map((root) => root + sep);
    const lines = `${output}\n${errors}`.split("\n").filter((line) => {
      const file = /^(.+?)\(\d+,\d+\): /.exec(line)?.[1];
      return file !== undefined && roots.some((root) => resolve(folder, file).startsWith(root));
    });
    if (lines.length > 0) return lines.join("\n");
    // A failure that names no file of ours (the compiler could not run, a broken configuration) is reported as is.
    const failure = `${output}\n${errors}`
      .split("\n")
      .filter((line) => /error/i.test(line) && !/\(\d+,\d+\): /.test(line));
    return exit !== 0 && failure.length > 0
      ? `The type-check could not run:\n${failure.join("\n")}`
      : "No type errors in the init files.";
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Loads the init files in a throwaway workspace host; what failed and what they declare. */
async function dryRun(k: KernelContext, workspace: WorkspaceRuntime): Promise<string> {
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
          registry = payload as Registry;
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
    return `The init files did not load: ${error instanceof Error ? error.message : String(error)}`;
  } finally {
    host.stop();
    rmSync(dir, { recursive: true, force: true });
  }
  const lines: string[] = [];
  for (const file of ready?.loaded ?? []) lines.push(`- loaded ${file}`);
  for (const { file, message } of ready?.errors ?? []) lines.push(`- FAILED ${file}: ${message}`);
  if (registry !== undefined) lines.push("", ...describeRegistry(registry));
  return lines.join("\n");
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
    `- agents context: ${registry.agents === null ? "none" : JSON.stringify(registry.agents.agentsFiles)}`,
    `- agent tools: ${list(registry.tools.map((entry) => entry.name))}`,
    `- tool hooks: ${registry.toolHooks.length}`,
  ];
}

/** Every widget of the live registry rendered out of sight in the user's window. */
async function renderWidgets(k: KernelContext, workspace: WorkspaceRuntime, call: CallContext): Promise<string> {
  const widgets = workspace.registry.widgets;
  if (widgets.length === 0) {
    return "The live workspace declares no widget (reload its init files after changing them: `workspaces.reload_init`).";
  }
  if (!k.methods.has("windows.check_widget") || k.windows.connections().length === 0) {
    return `No omfp window is open to render ${widgets.map((widget) => widget.name).join(", ")}; the user sees them once they open omfp.`;
  }
  const lines: string[] = [];
  for (const widget of widgets) {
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
        `- ${widget.name}: ${report.state.replaceAll("_", " ")} in window ${checked.windowId}${checked.settled ? "" : " (still loading)"}`,
        ...problems.map((problem) => `  - ${problem.split("\n").join("\n    ")}`),
      );
    } catch (error) {
      lines.push(`- ${widget.name}: not rendered: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return lines.join("\n");
}
