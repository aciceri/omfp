/**
 * Importing what today's omfp (the Rust daemon) keeps, only reading its files; both methods are a window's only
 * (`unauthorized` for agents and workspace code):
 *
 * - `workspaces.import { path, name? }` (DMN-1140..DMN-1144) makes a new workspace under the workspaces root
 *   (`createWorkspace`) holding a link to every visible top-level entry of the old workspace folder (its repositories
 *   and worktrees, its `AGENTS.md`), and a `.omfp/init.ts` generated from the old `.omfp/`: `views.json`
 *   (`ctx.views.define`, the default view first; its floating panels in a window module `panels.ts`), `keymap.json`
 *   (`ctx.keys.bind`), `jobs.json` (`ctx.jobs.define`, every scheduled job and service disabled, since the old daemon
 *   still runs them; the prompt files they name copied to `.omfp/prompts/`), `widgets/<name>/` (copied,
 *   `ctx.widgets.define`) and the old window-side `init.ts` (copied as the window module `window.ts`,
 *   `ctx.window.load`). The old `data/` and `drafts/` are the old daemon's and window's state: left alone.
 * - `settings.import { from? }` (DMN-1145) copies the `[ui]` and `[keymap]` entries of the old `config.toml` and its
 *   `theme.css` into this daemon's config folder, each only where this one has none, through `settings.set` and
 *   `theme.set`.
 *
 * Each answers what it imported and what it skipped, one line per thing.
 */

import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type {
  ImportedWorkspace,
  ImportReport,
  KeymapEntry,
  KeymapMode,
  Settings,
  Theme,
  UiSettings,
} from "@omfp/protocol";
import type { CallContext, KernelContext } from "../kernel/context.ts";
import { Params } from "../kernel/errors.ts";
import { RpcFailure } from "../rpc.ts";
import { setKey, tomlValue } from "./settings/toml.ts";
import { parseConfig } from "./settings.ts";
import { WIDGET_NAME } from "./views.ts";
import { createWorkspace, existingDirectory } from "./workspaces.ts";

/** The old daemon's folder in a workspace. */
const OMFP_DIR = ".omfp";
/** A widget folder's entry files, the first present wins (the old daemon's AGT-012). */
const WIDGET_ENTRIES = ["index.tsx", "index.ts", "index.jsx", "index.js"];
/** The file an old `views.mount` with code leaves in its widget folder: not a file of the widget. */
const MOUNT_MARKER = ".omfp-mount";
/** The key binding modes of the old `keymap.json`. */
const MODES: readonly KeymapMode[] = ["normal", "threads", "view", "insert", "cmdline"];
/** The old `jobs.json` job keys, in the order the generated code writes them. */
const JOB_KEYS = ["description", "trigger", "schedule", "missed", "command", "cwd", "restart", "prompt", "enabled"];
const PROMPT_KEYS = ["text", "thread", "model", "thinkingLevel", "approvalMode"];
/** A layout node printed on one line up to this length, else indented. */
const ONE_LINE = 100;

export function install(k: KernelContext): void {
  k.methods.define("workspaces.import", (raw, call): ImportedWorkspace => {
    windowOnly(call, "workspaces.import");
    const params = new Params("workspaces.import", raw);
    const source = existingDirectory(params.string("path"));
    const name = params.optionalString("name");
    const plan = planImport(source);
    const workspace = createWorkspace(k, {
      ...(name === undefined ? { fallbackName: basename(source) } : { name }),
      populate: (folder) => writeImport(folder, plan),
    });
    return { workspace: k.workspaces.dto(workspace), imported: plan.imported, skipped: plan.skipped };
  });
  k.methods.define("settings.import", async (raw, call): Promise<ImportReport> => {
    windowOnly(call, "settings.import");
    const params = new Params("settings.import", raw ?? {});
    const from = existingDirectory(params.optionalString("from") ?? oldConfigDir());
    if (k.paths.configDir !== undefined && resolve(k.paths.configDir) === from) {
      throw params.invalid(`${from} is this daemon's own config folder`);
    }
    return importSettings(k, call, from);
  });
}

function windowOnly(call: CallContext, method: string): void {
  if (call.principal.kind !== "window") throw new RpcFailure("unauthorized", `${method} is for a window`);
}

/** The old omfp's config folder: `$XDG_CONFIG_HOME/omfp` when that is absolute, else `~/.config/omfp`. */
function oldConfigDir(): string {
  const xdg = process.env.XDG_CONFIG_HOME;
  return join(xdg !== undefined && isAbsolute(xdg) ? xdg : join(homedir(), ".config"), "omfp");
}

/** What `workspaces.import` puts in the new folder, read from the old one before anything is made. */
export interface ImportPlan {
  /** Symlinks in the new folder: `name` → `target` (absolute, resolved). */
  links: { name: string; target: string }[];
  /** Files copied: `from` (absolute) → `to` (relative to the new folder). */
  copies: { from: string; to: string }[];
  /** Files written: `to` (relative to the new folder) → `text`; `.omfp/init.ts` among them. */
  writes: { to: string; text: string }[];
  imported: string[];
  skipped: string[];
}

/** Reads the old workspace folder `source` (absolute) and plans the new one; reads only. */
export function planImport(source: string): ImportPlan {
  const plan: ImportPlan = { links: [], copies: [], writes: [], imported: [], skipped: [] };
  for (const entry of readdirSync(source, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name === OMFP_DIR) continue;
    if (entry.name.startsWith(".")) {
      plan.skipped.push(`${entry.name} (hidden: not linked)`);
      continue;
    }
    const full = join(source, entry.name);
    const stat = statSync(full, { throwIfNoEntry: false });
    if (stat === undefined || !(stat.isDirectory() || stat.isFile())) {
      plan.skipped.push(`${entry.name} (${stat === undefined ? "a dangling link" : "neither a folder nor a file"})`);
      continue;
    }
    const target = realpathSync(full);
    plan.links.push({ name: entry.name, target });
    plan.imported.push(`link ${entry.name}${stat.isDirectory() ? "/" : ""} → ${target}`);
  }
  const old = join(source, OMFP_DIR);
  const code = new InitCode(source);
  if (isDirectory(old)) {
    const known = ["views.json", "keymap.json", "jobs.json", "init.ts", "widgets", "prompts"];
    for (const name of readdirSync(old).sort()) {
      if (name === "data") plan.skipped.push(".omfp/data/ (the old daemon's state)");
      else if (name === "drafts") plan.skipped.push(".omfp/drafts/ (the old window's drafts)");
      else if (!known.includes(name)) plan.skipped.push(`.omfp/${name} (unknown to the importer)`);
    }
    const widgets = importWidgets(old, plan, code);
    importViews(old, plan, code);
    importKeymap(old, plan, code);
    importJobs(old, plan, code);
    importWindowCode(old, plan, code, widgets);
  } else {
    plan.skipped.push(".omfp/ (none: links only)");
  }
  plan.writes.push({ to: join(OMFP_DIR, "init.ts"), text: code.text() });
  return plan;
}

/** Makes what `plan` says in the new `folder`. */
function writeImport(folder: string, plan: ImportPlan): void {
  for (const { name, target } of plan.links) symlinkSync(target, join(folder, name));
  for (const { from, to } of plan.copies) {
    mkdirSync(dirname(join(folder, to)), { recursive: true });
    copyFileSync(from, join(folder, to));
  }
  for (const { to, text } of plan.writes) {
    mkdirSync(dirname(join(folder, to)), { recursive: true });
    writeFileSync(join(folder, to), text);
  }
}

/** The generated `.omfp/init.ts`, section by section. */
class InitCode {
  readonly #sections: string[][] = [];

  constructor(private readonly source: string) {}

  /** Adds a section: its heading comment, then its lines (statements and comments, unindented). */
  section(heading: string, lines: string[]): void {
    if (lines.length > 0) this.#sections.push([`// ${heading}`, ...lines]);
  }

  text(): string {
    const body =
      this.#sections.length === 0
        ? ["  // The old workspace declared nothing besides its folders."]
        : this.#sections.flatMap((lines, index) => [...(index > 0 ? [""] : []), ...lines.map((line) => `  ${line}`)]);
    return [
      `// Generated by \`workspaces.import\` from the old omfp's workspace ${this.source}, which is still the old`,
      "// omfp's: its folders are links here. Edit this file freely, then `:reload-init` applies it.",
      'import type { Context } from "@omfp/daemon/workspace";',
      "",
      "export default function apply(ctx: Context) {",
      ...body,
      "}",
      "",
    ].join("\n");
  }
}

/** Copies `.omfp/widgets/<name>/` and declares each widget; answers the names declared. */
function importWidgets(old: string, plan: ImportPlan, code: InitCode): Set<string> {
  const declared = new Set<string>();
  const library = join(old, "widgets");
  if (!isDirectory(library)) return declared;
  const lines: string[] = [];
  for (const name of readdirSync(library).sort()) {
    const folder = join(library, name);
    if (!isDirectory(folder)) {
      plan.skipped.push(`.omfp/widgets/${name} (not a widget folder)`);
      continue;
    }
    if (name.startsWith(".") || !WIDGET_NAME.test(name)) {
      plan.skipped.push(`.omfp/widgets/${name}/ (not a valid widget name)`);
      continue;
    }
    const files = filesOf(folder).filter((file) => file !== MOUNT_MARKER);
    for (const file of files) plan.copies.push({ from: join(folder, file), to: join(OMFP_DIR, "widgets", name, file) });
    const entry = WIDGET_ENTRIES.find((candidate) => files.includes(candidate));
    if (entry === undefined) {
      plan.skipped.push(`widget ${name} (copied, but it has no index.tsx, index.ts, index.jsx or index.js to declare)`);
      continue;
    }
    lines.push(`ctx.widgets.define(${str(name)}, ${str(`./widgets/${name}/${entry}`)});`);
    declared.add(name);
    const made = files.length === 0 ? "" : existsSync(join(folder, MOUNT_MARKER)) ? ", made by an agent's mount" : "";
    plan.imported.push(`widget ${name} (${files.length} file${files.length === 1 ? "" : "s"} copied${made})`);
  }
  code.section("Widgets (the old .omfp/widgets/, copied).", lines);
  return declared;
}

/** `.omfp/views.json`: its views (the old default first) and its panels. */
function importViews(old: string, plan: ImportPlan, code: InitCode): void {
  const manifest = readJson(old, "views.json", plan);
  if (manifest === undefined) return;
  const views = manifest.views;
  if (!isObject(views) || Object.keys(views).length === 0) {
    plan.skipped.push(".omfp/views.json (no views)");
    return;
  }
  const ids = Object.keys(views);
  const first = typeof manifest.default === "string" && ids.includes(manifest.default) ? manifest.default : ids[0];
  const lines: string[] = [];
  const declared: string[] = [];
  for (const id of [first ?? "", ...ids.filter((id) => id !== first)]) {
    const view = views[id];
    const layout = isObject(view) ? view.layout : undefined;
    if (!isObject(view) || !(typeof layout === "string" || Array.isArray(layout))) {
      plan.skipped.push(`view ${id} (no layout)`);
      continue;
    }
    const title = typeof view.title === "string" ? view.title : id;
    lines.push(...statement(`ctx.views.define(${str(id)}, `, { title, layout }, ");"));
    declared.push(id);
    plan.imported.push(`view ${id}${id === first ? " (the old default)" : ""}`);
  }
  // omfp-next's default view is the one named `default`, else the first by id.
  const shown = declared.includes("default") ? "default" : declared.toSorted()[0];
  if (first !== undefined && declared.includes(first) && shown !== first) {
    lines.unshift(
      `// The old default view was ${first}; omfp-next opens ${shown}, the first by id, unless one is named default.`,
    );
    plan.skipped.push(
      `the old default view ${first} (omfp-next opens ${shown} first: rename a view to default to choose)`,
    );
  }
  code.section("Views (the old .omfp/views.json).", lines);
  const panels = manifest.panels;
  if (!isObject(panels) || Object.keys(panels).length === 0) return;
  const module = [
    "// Generated by `workspaces.import`: the floating panels of the old omfp's .omfp/views.json.",
    'import type { InitApi } from "omfp/sdk";',
    "",
    "export default function init(omfp: InitApi) {",
    ...Object.entries(panels).flatMap(([id, node]) => statement(`omfp.panel(${str(id)}, `, node, ");", "  ")),
    "}",
    "",
  ];
  plan.writes.push({ to: join(OMFP_DIR, "panels.ts"), text: module.join("\n") });
  code.section("Panels (the old .omfp/views.json's panels), floating over every view.", [
    'ctx.window.load("./panels.ts");',
  ]);
  for (const id of Object.keys(panels)) plan.imported.push(`panel ${id} (in .omfp/panels.ts)`);
}

/** `.omfp/keymap.json`'s bindings, in file order. */
function importKeymap(old: string, plan: ImportPlan, code: InitCode): void {
  const file = readJson(old, "keymap.json", plan);
  if (file === undefined) return;
  if (!Array.isArray(file.bindings)) {
    plan.skipped.push(".omfp/keymap.json (no `bindings` list)");
    return;
  }
  const lines: string[] = [];
  for (const binding of file.bindings as unknown[]) {
    const mode = isObject(binding) ? (binding.mode ?? "normal") : undefined;
    const args = isObject(binding) ? (binding.args ?? []) : undefined;
    if (
      !isObject(binding) ||
      typeof binding.keys !== "string" ||
      binding.keys.trim() === "" ||
      typeof binding.command !== "string" ||
      !MODES.includes(mode as KeymapMode) ||
      !Array.isArray(args) ||
      !args.every((arg) => typeof arg === "string")
    ) {
      plan.skipped.push(`key binding ${JSON.stringify(binding)} (not { keys, command, mode?, args? })`);
      continue;
    }
    const rest = [str(binding.keys), str(binding.command), ...args.map(str)].join(", ");
    lines.push(mode === "normal" ? `ctx.keys.bind(${rest});` : `ctx.keys.bindIn(${str(mode as string)}, ${rest});`);
    plan.imported.push(
      `key ${mode === "normal" ? "" : `${mode as string} `}${binding.keys} → ${binding.command || "(unbound)"}`,
    );
  }
  code.section("Keys (the old .omfp/keymap.json).", lines);
}

/** `.omfp/jobs.json`'s jobs, scheduled ones and services disabled; the prompt files they name copied. */
function importJobs(old: string, plan: ImportPlan, code: InitCode): void {
  const file = readJson(old, "jobs.json", plan);
  if (file === undefined) return;
  if (!isObject(file.jobs)) {
    plan.skipped.push(".omfp/jobs.json (no `jobs` object)");
    return;
  }
  const lines: string[] = [];
  const copied = new Set<string>();
  for (const [name, job] of Object.entries(file.jobs)) {
    if (!isObject(job) || [job.command, job.prompt].filter((kind) => kind !== undefined).length !== 1) {
      plan.skipped.push(`job ${name} (not a job with exactly one of command and prompt)`);
      continue;
    }
    if (job.prompt !== undefined && !(isObject(job.prompt) && typeof job.prompt.text === "string")) {
      plan.skipped.push(`job ${name} (its prompt has no text)`);
      continue;
    }
    const trigger = typeof job.trigger === "string" ? job.trigger : "manual";
    const spec: Record<string, unknown> = {};
    for (const key of JOB_KEYS) {
      const value = job[key];
      if (value === undefined) continue;
      spec[key] = isObject(value)
        ? Object.fromEntries(
            PROMPT_KEYS.filter((inner) => value[inner] !== undefined).map((inner) => [inner, value[inner]]),
          )
        : value;
    }
    const left = [
      ...Object.keys(job).filter((key) => !JOB_KEYS.includes(key)),
      ...(isObject(job.prompt) ? Object.keys(job.prompt).filter((key) => !PROMPT_KEYS.includes(key)) : []),
    ];
    if (left.length > 0) plan.skipped.push(`job ${name}: ${left.map((key) => `\`${key}\``).join(", ")} left out`);
    // The old daemon restarted a service always by default; the new one on failure.
    if (trigger === "service" && spec.restart === undefined) spec.restart = "always";
    const why =
      job.enabled === false
        ? "Disabled in the old .omfp/jobs.json too."
        : trigger === "schedule"
          ? `Disabled on import: the old omfp still runs it on its schedule \`${String(job.schedule)}\`.`
          : trigger === "service"
            ? "Disabled on import: the old omfp keeps this service running."
            : undefined;
    if (why !== undefined) {
      spec.enabled = false;
      lines.push(`// ${why}`);
      if (job.enabled !== false)
        lines.push("// Set `enabled: true` (then `:reload-init`) once the old daemon no longer runs it.");
    }
    lines.push(...statement(`ctx.jobs.define(${str(name)}, `, spec, ");"));
    plan.imported.push(`job ${name} (${trigger}${why === undefined ? "" : ", disabled"})`);
    const texts = [job.command, isObject(job.prompt) ? job.prompt.text : undefined].filter(
      (text): text is string => typeof text === "string",
    );
    for (const text of texts) copyPrompts(old, name, text, plan, copied);
  }
  code.section("Jobs (the old .omfp/jobs.json).", lines);
  const prompts = join(old, "prompts");
  if (!isDirectory(prompts)) return;
  for (const file of filesOf(prompts)) {
    if (!copied.has(file)) plan.skipped.push(`.omfp/prompts/${file} (named by no job)`);
  }
}

/** Plans the copy of every `.omfp/prompts/<file>` that `text` (job `name`'s prompt or command) names. */
function copyPrompts(old: string, name: string, text: string, plan: ImportPlan, copied: Set<string>): void {
  const prompts = join(old, "prompts");
  for (const match of text.matchAll(/\.omfp\/prompts\/([^\s`'"()<>[\],;]+)/g)) {
    const named = match[1] ?? "";
    // A sentence's full stop or colon after the path is not part of it.
    const file = [named, named.replace(/[.:!?]+$/, "")].find((candidate) => isFile(join(prompts, candidate)));
    if (file === undefined || relative(prompts, join(prompts, file)).startsWith(`..${sep}`)) {
      plan.skipped.push(`.omfp/prompts/${named} (named by job ${name}, not found)`);
      continue;
    }
    const relativePath = relative(prompts, join(prompts, file));
    if (copied.has(relativePath)) continue;
    copied.add(relativePath);
    plan.copies.push({ from: join(prompts, relativePath), to: join(OMFP_DIR, "prompts", relativePath) });
    plan.imported.push(`prompt .omfp/prompts/${relativePath} (named by job ${name})`);
  }
}

/**
 * The old `.omfp/init.ts` (window code, the same `init(omfp: InitApi)` as a window module): copied as
 * `.omfp/window.ts` and loaded, or its load left commented out when it imports relative files that were not copied.
 */
function importWindowCode(old: string, plan: ImportPlan, code: InitCode, widgets: Set<string>): void {
  const file = join(old, "init.ts");
  if (!isFile(file)) return;
  const text = readFileSync(file, "utf8");
  const missing = [...text.matchAll(/(?:\bfrom|\bimport)\s*\(?\s*["'](\.\.?\/[^"']+)["']/g)]
    .map((match) => match[1] ?? "")
    .filter((specifier) => {
      const widget = /^\.\/widgets\/([^/]+)\//.exec(specifier)?.[1];
      return widget === undefined || !widgets.has(widget);
    });
  plan.copies.push({ from: file, to: join(OMFP_DIR, "window.ts") });
  if (missing.length === 0) {
    code.section("Window code (the old .omfp/init.ts, copied as window.ts): every window on the workspace runs it.", [
      'ctx.window.load("./window.ts");',
    ]);
    plan.imported.push(".omfp/init.ts (window code, as .omfp/window.ts, loaded)");
    return;
  }
  const list = missing.join(", ");
  code.section("Window code (the old .omfp/init.ts, copied as window.ts).", [
    `// Not loaded: it imports ${list}, which the import did not copy. Copy them, then uncomment:`,
    '// ctx.window.load("./window.ts");',
  ]);
  plan.skipped.push(
    `.omfp/init.ts's load (copied as .omfp/window.ts, but it imports ${list}: its load is commented out)`,
  );
}

/** `.omfp/<name>` parsed as a JSON object; `undefined` (reported when present) otherwise. */
function readJson(old: string, name: string, plan: ImportPlan): Record<string, unknown> | undefined {
  const file = join(old, name);
  if (!existsSync(file)) return undefined;
  try {
    const value: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (isObject(value)) return value;
    plan.skipped.push(`.omfp/${name} (not a JSON object)`);
  } catch (error) {
    plan.skipped.push(`.omfp/${name} (${error instanceof Error ? error.message : String(error)})`);
  }
  return undefined;
}

/** Imports the old config folder `from`'s settings and theme where this daemon has none. */
async function importSettings(k: KernelContext, call: CallContext, from: string): Promise<ImportReport> {
  const report: ImportReport = { imported: [], skipped: [] };
  const configFile = join(from, "config.toml");
  if (isFile(configFile)) {
    const current = (await k.methods.call("settings.get", {}, call)) as Settings;
    let raw: Record<string, unknown> = {};
    try {
      raw = Bun.TOML.parse(readFileSync(configFile, "utf8")) as Record<string, unknown>;
    } catch (error) {
      report.skipped.push(`${configFile} (${error instanceof Error ? error.message : String(error)})`);
    }
    const ui: Partial<UiSettings> = {};
    const keymap: KeymapEntry[] = [];
    for (const [table, value] of Object.entries(raw)) {
      if (table === "ui" && isObject(value)) importUi(value, current, ui, report);
      else if (table === "keymap" && isObject(value)) importKeys(value, current, keymap, report);
      else report.skipped.push(`[${table}] (the old daemon's own)`);
    }
    if (Object.keys(ui).length > 0 || keymap.length > 0) {
      await k.methods.call("settings.set", { ...(Object.keys(ui).length > 0 ? { ui } : {}), keymap }, call);
    }
  } else {
    report.skipped.push(`${configFile} (none)`);
  }
  const themeFile = join(from, "theme.css");
  if (isFile(themeFile)) {
    const current = (await k.methods.call("theme.get", {}, call)) as Theme;
    if (current.css !== null && current.css !== undefined && current.css !== "") {
      report.skipped.push("theme.css (this daemon has one already)");
    } else {
      try {
        await k.methods.call("theme.set", { css: readFileSync(themeFile, "utf8") }, call);
        report.imported.push("theme.css");
      } catch (error) {
        report.skipped.push(`theme.css (${error instanceof Error ? error.message : String(error)})`);
      }
    }
  } else {
    report.skipped.push(`${themeFile} (none)`);
  }
  if (isFile(join(from, "init.ts"))) report.skipped.push("init.ts (the old user init file: copy it by hand)");
  return report;
}

/** Each `[ui]` key this daemon's file lacks and accepts goes into `ui`. */
function importUi(
  old: Record<string, unknown>,
  current: Settings,
  ui: Partial<UiSettings>,
  report: ImportReport,
): void {
  for (const [key, value] of Object.entries(old)) {
    let text = "";
    try {
      if (isObject(value)) {
        for (const [inner, innerValue] of Object.entries(value))
          text = setKey(text, `ui.${key}`, inner, toml(innerValue));
      } else {
        text = setKey(text, "ui", key, toml(value));
      }
      const parsed = parseConfig(text).settings.ui;
      for (const [field, fieldValue] of Object.entries(parsed) as [keyof UiSettings, unknown][]) {
        if (current.ui[field] !== undefined && current.ui[field] !== null) {
          report.skipped.push(`[ui] ${key} (set here already)`);
        } else {
          (ui as Record<string, unknown>)[field] = fieldValue;
          report.imported.push(`[ui] ${key} = ${JSON.stringify(fieldValue)}`);
        }
      }
    } catch (error) {
      report.skipped.push(`[ui] ${key} (${error instanceof Error ? error.message : String(error)})`);
    }
  }
}

/** Each `[keymap]` binding whose mode and keys this daemon's file does not bind goes into `keymap`. */
function importKeys(
  old: Record<string, unknown>,
  current: Settings,
  keymap: KeymapEntry[],
  report: ImportReport,
): void {
  const entries: [string, string, unknown][] = [];
  for (const [keys, value] of Object.entries(old)) {
    if (isObject(value)) {
      for (const [inner, command] of Object.entries(value)) entries.push([`keymap.${keys}`, inner, command]);
    } else {
      entries.push(["keymap", keys, value]);
    }
  }
  for (const [table, keys, command] of entries) {
    const label = `[${table}] ${keys}`;
    try {
      const [entry] = parseConfig(setKey("", table, keys, toml(command))).settings.keymap;
      if (entry === undefined) continue;
      if (current.keymap.some((bound) => bound.mode === entry.mode && bound.keys === entry.keys)) {
        report.skipped.push(`${label} (bound here already)`);
        continue;
      }
      keymap.push(entry);
      report.imported.push(`${label} → ${entry.command}`);
    } catch (error) {
      report.skipped.push(`${label} (${error instanceof Error ? error.message : String(error)})`);
    }
  }
}

/** A TOML scalar as text; throws for anything else. */
function toml(value: unknown): string {
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return tomlValue(value);
  throw new Error("not a string, a number or a boolean");
}

/**
 * `prefix` + `value` as a TypeScript literal + `suffix`: one line when short, else the value's JSON indented under the
 * statement (by `indent` more). Object keys that are identifiers lose their quotes (a quote inside a JSON string is
 * always escaped, so `"key":` is a key).
 */
function statement(prefix: string, value: unknown, suffix: string, indent = ""): string[] {
  const literal = (json: string) => json.replace(/(?<!\\)"([A-Za-z_$][\w$]*)":/g, "$1:");
  const line = `${indent}${prefix}${literal(JSON.stringify(value))}${suffix}`;
  if (line.length <= ONE_LINE) return [line];
  const lines = `${prefix}${literal(JSON.stringify(value, null, 2))}${suffix}`.split("\n");
  return lines.map((text) => `${indent}${text}`);
}

/** A string literal. */
function str(text: string): string {
  return JSON.stringify(text);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isDirectory(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isDirectory() === true;
}

function isFile(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isFile() === true;
}

/**
 * Every file below `folder`, relative to it and sorted: links to files count as files, links to folders are not
 * followed (the old daemon's widget files).
 */
function filesOf(folder: string, prefix = ""): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(join(folder, prefix), { withFileTypes: true })) {
    const path = prefix === "" ? entry.name : join(prefix, entry.name);
    if (entry.isDirectory()) files.push(...filesOf(folder, path));
    else if (entry.isFile() || (entry.isSymbolicLink() && isFile(join(folder, path)))) files.push(path);
  }
  return files.sort();
}
