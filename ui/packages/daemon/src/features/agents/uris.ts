/**
 * The `omfp://` resources agents read (DMN-062, DMN-198, AGT-042): the docs index, the docs (`docs/*.md` of this
 * package), the method catalogue and the built-in widgets' sources (`<webDir>/builtin-widgets/`, written by the web
 * bundle's build). Read-only; a thread reads them with its `read` tool (`pi/features/uris.ts`).
 */

import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { RpcFailure } from "../../rpc.ts";
import { describeMethod, listMethods, METHODS_URL } from "./catalog.ts";
import type { UriContent } from "./contract.ts";

export const DOCS_URL = "omfp://docs";
export const WIDGETS_DOCS_URL = "omfp://docs/widgets";
export const SHELL_DOCS_URL = "omfp://docs/shell";
export const BUILTIN_URL = "omfp://widgets/builtin";
export const KEYMAP_URL = "omfp://keymap";
export const VIEWS_SCHEMA_URL = "omfp://schemas/views.json";

/** The docs served under `omfp://docs/<name>`, from this package's `docs/<name>.md`. */
const DOCS: Readonly<Record<string, string>> = {
  widgets: "widgets, views and init files (`.omfp/init.ts`), the `omfp/sdk` SDK and the `omfp/kit` kit",
  shell: "the window: left column, mode line and view tabs, `:` commands, default keys; logging in",
};

/** What `omfp://` reads need from the daemon. */
export interface UriHost {
  /** Whether this daemon defines a protocol method. */
  defined(method: string): boolean;
  /** The web bundle the daemon serves, holding `builtin-widgets/`; `undefined` without one. */
  webDir: string | undefined;
}

/** Reads `uri`; `not_found` for an unknown one, naming what exists. */
export function readUri(uri: string, host: UriHost): UriContent {
  const url = uri.replace(/\/+$/, "");
  if (url === DOCS_URL) return markdown(docsIndex());
  const doc = url.startsWith(`${DOCS_URL}/`) ? url.slice(DOCS_URL.length + 1) : undefined;
  if (doc !== undefined && Object.hasOwn(DOCS, doc)) {
    return markdown(readFileSync(new URL(`../../../docs/${doc}.md`, import.meta.url), "utf8"));
  }
  if (url === KEYMAP_URL) return markdown(keymap());
  if (url === VIEWS_SCHEMA_URL) {
    return {
      text: readFileSync(new URL("../../../docs/views.schema.json", import.meta.url), "utf8"),
      contentType: "application/json",
    };
  }
  if (url === METHODS_URL) return markdown(listMethods(host.defined));
  if (url.startsWith(`${METHODS_URL}/`))
    return markdown(describeMethod(url.slice(METHODS_URL.length + 1), host.defined));
  if (url === BUILTIN_URL) return markdown(listBuiltins(builtinFolder(host)));
  if (url.startsWith(`${BUILTIN_URL}/`)) return readBuiltin(builtinFolder(host), url.slice(BUILTIN_URL.length + 1));
  throw new RpcFailure(
    "not_found",
    `unknown omfp URL ${uri}: omfp serves ${DOCS_URL} (the index of these docs), ${Object.keys(DOCS)
      .map((name) => `${DOCS_URL}/${name}`)
      .join(", ")}, ${KEYMAP_URL} (the default keys and commands), ${VIEWS_SCHEMA_URL} (the views manifest's JSON ` +
      `Schema), ${METHODS_URL} (the protocol methods omfp_call accepts) and ${METHODS_URL}/<name> (one's types), ` +
      `${BUILTIN_URL} (the built-in widgets) and ${BUILTIN_URL}/<name>[/<path>] (their sources)`,
  );
}

/** `omfp://docs`: one line per resource. */
function docsIndex(): string {
  return [
    "# omfp docs",
    "",
    "Read-only `omfp://` resources about omfp, for agents (read them with the `read` tool; `offset` and `limit` page",
    "through a long one):",
    "",
    ...Object.entries(DOCS).map(([name, what]) => `- ${DOCS_URL}/${name} — ${what}.`),
    `- ${KEYMAP_URL} — the window's default keys and built-in commands.`,
    `- ${VIEWS_SCHEMA_URL} — the JSON Schema of a workspace's views manifest (the \`views/<id>\` topic, \`views.set\`).`,
    `- ${BUILTIN_URL} — the built-in widgets; ${BUILTIN_URL}/<name>[/<path>] their sources.`,
    `- ${METHODS_URL} — the protocol methods \`omfp_call\` accepts; ${METHODS_URL}/<name> gives one's params and`,
    "  result types.",
    "",
    "Check the workspace's init files and widgets with `workspaces.check` (one widget: `windows.check_widget`), and",
    `what the open windows show with \`windows.list\` / \`windows.state\`, all through \`omfp_call\``,
    `(${WIDGETS_DOCS_URL}, "Checking your work in the window").`,
    "",
  ].join("\n");
}

/** One default binding or built-in command of `docs/keymap-defaults.json`. */
interface KeymapDefaults {
  bindings: { mode: string; keys: string; command: string; args?: string[] }[];
  commands: { id: string; title: string; aliases?: string[]; description?: string }[];
}

/** `omfp://keymap`: the window's default bindings by mode, then its built-in commands. */
function keymap(): string {
  const defaults = JSON.parse(
    readFileSync(new URL("../../../docs/keymap-defaults.json", import.meta.url), "utf8"),
  ) as KeymapDefaults;
  const lines = ["# omfp keys and commands", "", "## Default bindings"];
  for (const mode of [...new Set(defaults.bindings.map((binding) => binding.mode))]) {
    lines.push("", `### ${mode}`, "");
    for (const binding of defaults.bindings.filter((candidate) => candidate.mode === mode)) {
      const args = binding.args?.length ? ` ${JSON.stringify(binding.args)}` : "";
      lines.push(`- \`${binding.keys}\` → \`${binding.command}\`${args}`);
    }
  }
  lines.push("", "## Commands", "");
  for (const command of defaults.commands) {
    const aliases = command.aliases?.length ? ` (${command.aliases.map((alias) => `:${alias}`).join(", ")})` : "";
    lines.push(
      `- \`${command.id}\` — ${command.title}${aliases}${command.description ? `: ${command.description}` : ""}`,
    );
  }
  return `${lines.join("\n")}\n`;
}

function markdown(text: string): UriContent {
  return { text, contentType: "text/markdown" };
}

function builtinFolder(host: UriHost): string {
  const folder = host.webDir === undefined ? undefined : join(host.webDir, "builtin-widgets");
  if (folder === undefined || !existsSync(folder)) {
    throw new RpcFailure("not_found", "no built-in widget sources: this omfp daemon serves no web bundle");
  }
  return folder;
}

function builtinNames(folder: string): string[] {
  return readdirSync(folder, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

/** The files of a widget folder, relative, sorted. */
function files(folder: string): string[] {
  return (readdirSync(folder, { recursive: true }) as string[])
    .filter((path) => statSync(join(folder, path)).isFile())
    .sort();
}

/** `omfp://widgets/builtin`: every built-in with its files. */
function listBuiltins(folder: string): string {
  return [
    "# omfp built-in widgets",
    "",
    `Each is \`omfp:<name>\` in a view's layout. Read one's folder with ${BUILTIN_URL}/<name> and a file with`,
    `${BUILTIN_URL}/<name>/<path>. To change one, copy its files into a workspace folder and declare it with`,
    "`ctx.widgets.define(name, path)` in `.omfp/init.ts`.",
    "",
    ...builtinNames(folder).map((name) => `- \`omfp:${name}\`: ${files(join(folder, name)).join(", ")}`),
    "",
  ].join("\n");
}

/** `omfp://widgets/builtin/<name>` (the folder: files and the entry's source) or `…/<name>/<path>` (one file). */
function readBuiltin(folder: string, rest: string): UriContent {
  const slash = rest.indexOf("/");
  const name = slash < 0 ? rest : rest.slice(0, slash);
  const names = builtinNames(folder);
  if (!names.includes(name)) {
    throw new RpcFailure("not_found", `no built-in widget "${name}"; the built-ins are ${names.join(", ")}`);
  }
  const root = realpathSync(join(folder, name));
  if (slash >= 0) {
    const path = rest.slice(slash + 1);
    const file = resolve(root, path);
    if (relative(root, file).startsWith("..") || !existsSync(file) || !statSync(file).isFile()) {
      throw new RpcFailure("not_found", `omfp:${name} has no file ${path}; read ${BUILTIN_URL}/${name} for its files`);
    }
    if (!realpathSync(file).startsWith(root + sep)) {
      throw new RpcFailure("bad_request", `${path} is not a path inside the widget's folder`);
    }
    return { text: readFileSync(file, "utf8"), contentType: "text/plain" };
  }
  const listed = files(root);
  const lines = [
    `# omfp:${name}`,
    "",
    `Files (read one with ${BUILTIN_URL}/${name}/<path>):`,
    "",
    ...listed.map((path) => {
      const source = readFileSync(join(root, path), "utf8");
      return `- ${path} (${source.split("\n").length} lines, ${Buffer.byteLength(source)} bytes)`;
    }),
  ];
  const entry = ["index.tsx", "index.ts"].find((candidate) => listed.includes(candidate));
  if (entry !== undefined) {
    const source = readFileSync(join(root, entry), "utf8");
    lines.push("", `Entry \`${entry}\`:`, "", "```tsx", source.endsWith("\n") ? source.slice(0, -1) : source, "```");
  }
  return markdown(`${lines.join("\n")}\n`);
}
