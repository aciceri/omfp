/**
 * The `omfp://` resources agents read (DMN-062, DMN-198, AGT-042): the docs index (`docs/index.md` of this package),
 * one topic per other `docs/<topic>.md`, the method catalogue and the built-in widgets' sources
 * (`<webDir>/builtin-widgets/`, written by the web bundle's build). Read-only; a thread reads them with its `read`
 * tool (`pi/features/uris.ts`).
 */

import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { RpcFailure } from "../../rpc.ts";
import { describeMethod, listMethods, METHODS_URL } from "./catalog.ts";
import type { UriContent } from "./contract.ts";

export const DOCS_URL = "omfp://docs";
export const BUILTIN_URL = "omfp://widgets/builtin";
export const KEYMAP_URL = "omfp://keymap";
export const VIEWS_SCHEMA_URL = "omfp://schemas/views.json";

/** This package's `docs/` folder: `index.md` (served as `omfp://docs`) and one `<topic>.md` per topic. */
export const DOCS_DIR = new URL("../../../docs/", import.meta.url);

/** A topic's name: a file name of `docs/` without `.md`. */
const TOPIC = /^[a-z0-9-]+$/;

/** The topics served under `omfp://docs/<topic>`, sorted. */
export function docTopics(): string[] {
  return readdirSync(DOCS_DIR)
    .filter((file) => file.endsWith(".md") && file !== "index.md")
    .map((file) => file.slice(0, -".md".length))
    .sort();
}

function readDoc(file: string): string {
  return readFileSync(new URL(file, DOCS_DIR), "utf8");
}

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
  if (url === DOCS_URL) return markdown(readDoc("index.md"));
  if (url.startsWith(`${DOCS_URL}/`)) {
    const topic = url.slice(DOCS_URL.length + 1);
    if (TOPIC.test(topic) && topic !== "index" && existsSync(new URL(`${topic}.md`, DOCS_DIR))) {
      return markdown(readDoc(`${topic}.md`));
    }
    throw new RpcFailure("not_found", `unknown docs topic ${uri}; the topics are:\n\n${readDoc("index.md")}`);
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
    `unknown omfp URL ${uri}: omfp serves ${DOCS_URL} (the index of the docs and of the URLs below), ` +
      `${DOCS_URL}/<topic>, ${KEYMAP_URL} (the default keys and commands), ${VIEWS_SCHEMA_URL} (the views ` +
      `manifest's JSON Schema), ${METHODS_URL} (the protocol methods omfp_call accepts) and ${METHODS_URL}/<name> ` +
      `(one's types), ${BUILTIN_URL} (the built-in widgets) and ${BUILTIN_URL}/<name>[/<path>] (their sources)`,
  );
}

type KeymapBinding = { mode: string; keys: string; command: string; args?: string[] };

/** The core's and the default flavor's bindings and the built-in commands, as `docs/keymap-defaults.json` holds them. */
interface KeymapDefaults {
  bindings: { core: KeymapBinding[]; flavor: KeymapBinding[] };
  commands: { id: string; title: string; aliases?: string[]; description?: string }[];
}

/**
 * `omfp://keymap`: the core's bindings (every window's), then the default flavor's (bound from the user's init file
 * when it loads `@omfp/flavor`), each by mode, then the built-in commands.
 */
function keymap(): string {
  const defaults = JSON.parse(
    readFileSync(new URL("../../../docs/keymap-defaults.json", import.meta.url), "utf8"),
  ) as KeymapDefaults;
  const lines = ["# omfp keys and commands"];
  const section = (title: string, intro: string, bindings: KeymapBinding[]) => {
    lines.push("", `## ${title}`, "", intro);
    for (const mode of [...new Set(bindings.map((binding) => binding.mode))]) {
      lines.push("", `### ${mode}`, "");
      for (const binding of bindings.filter((candidate) => candidate.mode === mode)) {
        const args = binding.args?.length ? ` ${JSON.stringify(binding.args)}` : "";
        lines.push(`- \`${binding.keys}\` → \`${binding.command}\`${args}`);
      }
    }
  };
  section("Core bindings", "Every window has these, whatever the init files declare.", defaults.bindings.core);
  section(
    "Flavor bindings",
    "`@omfp/flavor`'s keys (`keys` part): bound from the user's init file when it loads the flavor " +
      "(the starter init.ts does). `ctx.keys.bind` and `:set` bindings of the same keys win.",
    defaults.bindings.flavor,
  );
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
