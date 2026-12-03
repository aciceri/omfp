/**
 * Widget and window modules to browser ES modules (DMN-084, DMN-085, after the Rust daemon's `widgets/compile.rs`):
 * types stripped and JSX on the automatic runtime (`react/jsx-runtime`, resolved by the window's import map) by
 * `Bun.build` on the one file, every import left as written, an inline source map, no down-levelling. A file fails on a
 * syntax error, on an import that is neither relative (`./`, `../`, to a file that exists) nor in the import map, and on
 * a name the bundle's module does not export (with the bundle's `widget-exports.json`); a failing module is replaced by
 * a stand-in that exports `compileError` and renders it. A card's one-file widget (`widgets.compile`, PRT-225) compiles
 * as `card.tsx` under the same rules, without relative imports.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, resolve } from "node:path";

/** The specifiers the window's import map resolves (AGT-012). */
export const IMPORT_MAP = ["react", "react/jsx-runtime", "react-dom", "omfp/sdk", "omfp/kit"] as const;

/** Export names of each import-map module, from the bundle's `widget-exports.json`. */
export type Exports = ReadonlyMap<string, ReadonlySet<string>>;

/** Why a module does not compile: `file` as shown to the user, `line` and `column` 1-based. */
export interface CompileError {
  file: string;
  line: number | null;
  column: number | null;
  message: string;
}

/** `file:line:column: message`, or `file: message` without a position. */
export function describeCompileError({ file, line, column, message }: CompileError): string {
  return line === null || column === null ? `${file}: ${message}` : `${file}:${line}:${column}: ${message}`;
}

/** The file name a card's one-file widget compiles as (PRT-225). */
export const CARD_FILE = "card.tsx";

/** Extensions compiled instead of served as they are. */
const COMPILED: Record<string, true> = { ".ts": true, ".tsx": true, ".mts": true, ".jsx": true };

/** Extensions tried, in order, for an import without one (as the Rust daemon resolves them). */
export const RESOLVE_EXTENSIONS = [".tsx", ".ts", ".jsx", ".js"] as const;

/** Whether the daemon compiles this file instead of serving its bytes. */
export function isCompiled(path: string): boolean {
  return COMPILED[extname(path)] === true;
}

/** The files a relative import `specifier` of `from` may name: itself, then with each of {@link RESOLVE_EXTENSIONS}. */
export function relativeCandidates(from: string, specifier: string): string[] {
  const path = resolve(dirname(from), specifier.split(/[?#]/)[0] ?? specifier);
  return extname(path) === "" ? [path, ...RESOLVE_EXTENSIONS.map((ext) => path + ext)] : [path];
}

/** The file a relative import `specifier` of `from` names: the first of its {@link relativeCandidates} that exists. */
export function resolveRelative(from: string, specifier: string): string | undefined {
  return relativeCandidates(from, specifier).find(
    (candidate) => statSync(candidate, { throwIfNoEntry: false })?.isFile() === true,
  );
}

/** Parses `widget-exports.json` (`{ "<specifier>": ["name", …] }`); `undefined` when absent or invalid. */
export function readExports(webDir: string | undefined): Exports | undefined {
  if (webDir === undefined) return undefined;
  const path = resolve(webDir, "widget-exports.json");
  if (!existsSync(path)) return undefined;
  try {
    const lists = JSON.parse(readFileSync(path, "utf8")) as Record<string, string[]>;
    return new Map(Object.entries(lists).map(([specifier, names]) => [specifier, new Set(names)]));
  } catch {
    return undefined;
  }
}

/** Which imports besides the import map a module may have. */
type Imports = "relative" | "import-map-only";

/** What to compile. */
interface Source {
  /** The absolute path of the file (a virtual one for a card). */
  path: string;
  /** How errors name it. */
  display: string;
  text: string;
  imports: Imports;
}

/** Compiles one widget or window module file; `display` names it in errors. */
export function compileFile(path: string, display: string, exports: Exports | undefined): Promise<string> {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    return Promise.reject(
      new CompileFailure({
        file: display,
        line: null,
        column: null,
        message: `cannot read the file: ${messageOf(error)}`,
      }),
    );
  }
  return compile({ path, display, text, imports: "relative" }, exports);
}

/** Compiles a card's one-file widget (PRT-225). */
export function compileCard(code: string, exports: Exports | undefined): Promise<string> {
  return compile(
    { path: `/omfp-card/${CARD_FILE}`, display: CARD_FILE, text: code, imports: "import-map-only" },
    exports,
  );
}

/** A rejected compile carries its `CompileError`. */
export class CompileFailure extends Error {
  constructor(readonly error: CompileError) {
    super(describeCompileError(error));
  }
}

async function compile(source: Source, exports: Exports | undefined): Promise<string> {
  const { path, display, text } = source;
  const loader = extname(path) === ".jsx" ? "jsx" : extname(path) === ".tsx" ? "tsx" : "ts";
  const transpiler = new Bun.Transpiler({ loader, trimUnusedImports: false });
  let scanned: { path: string; kind: string }[] = [];
  // The module as Bun prints it: every statement on its own lines, no comment, no type-only import.
  let transpiled: string | undefined;
  try {
    scanned = transpiler.scanImports(text);
    transpiled = transpiler.transformSync(text);
  } catch {
    // A file the scanner cannot parse: the build below says where.
  }
  const importError = checkImports(source, scanned, transpiled, exports);
  if (importError !== undefined) throw new CompileFailure(importError);
  const result = await Bun.build({
    entrypoints: [path],
    files: { [path]: text },
    external: ["*"],
    format: "esm",
    target: "browser",
    sourcemap: "inline",
    minify: false,
    throw: false,
    jsx: { runtime: "automatic", importSource: "react", development: false },
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
  });
  const output = result.outputs[0];
  if (!result.success || output === undefined) {
    const log = result.logs.find((entry) => entry.level === "error") ?? result.logs[0];
    throw new CompileFailure(positioned(display, log));
  }
  return await output.text();
}

/** A Bun build message or thrown error as a `CompileError` of `display`. */
function positioned(display: string, error: unknown): CompileError {
  const position = (error as { position?: { line?: number; column?: number } | null } | undefined)?.position;
  const line = typeof position?.line === "number" && position.line > 0 ? position.line : null;
  const column = typeof position?.column === "number" && line !== null ? Math.max(1, position.column) : null;
  return { file: display, line, column, message: messageOf(error) };
}

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "object" && error !== null && "message" in error) return String(error.message);
  return String(error);
}

/** The first import breaking AGT-012, by position. */
function checkImports(
  source: Source,
  scanned: readonly { path: string; kind: string }[],
  transpiled: string | undefined,
  exports: Exports | undefined,
): CompileError | undefined {
  const errors: { offset: number; message: string }[] = [];
  for (const { path: specifier, kind } of scanned) {
    // The JSX runtime the scanner reports for JSX itself (the dev runtime under NODE_ENV=development or test).
    if (kind === "require-call" && /^react(\/jsx-(dev-)?runtime)?$/.test(specifier)) continue;
    const reason = specifierError(source, specifier);
    if (reason !== undefined) errors.push({ offset: offsetOf(source.text, specifier), message: reason });
  }
  if (exports !== undefined && transpiled !== undefined) errors.push(...nameErrors(source.text, transpiled, exports));
  const first = errors.sort((a, b) => a.offset - b.offset)[0];
  if (first === undefined) return undefined;
  const { line, column } = lineColumn(source.text, first.offset);
  return { file: source.display, line, column, message: first.message };
}

function specifierError(source: Source, specifier: string): string | undefined {
  if ((IMPORT_MAP as readonly string[]).includes(specifier)) return undefined;
  const allowed = IMPORT_MAP.join(", ");
  if (source.imports === "import-map-only") {
    return `cannot import "${specifier}": a card is one file and imports only ${allowed}`;
  }
  if (specifier.startsWith("./") || specifier.startsWith("../")) {
    return resolveRelative(source.path, specifier) === undefined
      ? `cannot import "${specifier}": no such file`
      : undefined;
  }
  return `cannot import "${specifier}": a widget imports files by relative path (./…, ../…) and ${allowed}`;
}

/** `import { a, b as c } from "x"`, `import d, { e } from "x"`, `import d from "x"`, `export { f } from "x"`. */
const NAMED_IMPORT =
  /\b(import|export)\s+(?!type\b)((?:[A-Za-z_$][\w$]*\s*,?\s*)?(?:\{[^}]*\})?)\s*from\s*(["'])([^"'\n]+)\3/g;

/** {@link NAMED_IMPORT} where a transpiled module's statements start: at the start of a line. */
const STATEMENT_IMPORT = new RegExp(`^${NAMED_IMPORT.source.slice(2)}`, "gm");

/** A clause's default binding (`""` without one) and the names it takes from the braces (type-only ones left out). */
function clauseNames(clause: string): { head: string; named: string[] } {
  const braces = clause.indexOf("{");
  const head = (braces < 0 ? clause : clause.slice(0, braces)).replace(/,\s*$/, "").trim();
  if (braces < 0) return { head, named: [] };
  const named = clause
    .slice(braces + 1, clause.lastIndexOf("}"))
    .split(",")
    .map((entry) => entry.trim())
    .filter((item) => item !== "" && !item.startsWith("type "))
    .map((item) => item.split(/\s+as\s+/)[0]?.trim() ?? "")
    .filter((name) => name !== "");
  return { head, named };
}

/**
 * Names imported from import-map modules that the module does not export, read from the `transpiled` module (so
 * comments, strings and type-only imports of `text` are no imports); placed where `text` imports them.
 */
function nameErrors(text: string, transpiled: string, exports: Exports): { offset: number; message: string }[] {
  const missing: { specifier: string; name: string }[] = [];
  for (const [, keyword, clause = "", , specifier = ""] of transpiled.matchAll(STATEMENT_IMPORT)) {
    const names = exports.get(specifier);
    if (names === undefined) continue;
    const { head, named } = clauseNames(clause);
    if (keyword === "import" && head !== "" && !names.has("default")) missing.push({ specifier, name: "default" });
    for (const name of named) if (!names.has(name)) missing.push({ specifier, name });
  }
  if (missing.length === 0) return [];
  const code = withoutComments(text);
  return missing.map(({ specifier, name }) => ({
    offset: nameOffset(code, specifier, name) ?? offsetOf(text, specifier),
    message: name === "default" ? `${specifier} has no default export` : `${specifier} has no export named ${name}`,
  }));
}

/** Where `code` (comments blanked) first imports `name` (`default`: a default binding too) from `specifier`. */
function nameOffset(code: string, specifier: string, name: string): number | undefined {
  const word = new RegExp(`(?<![\\w$])${name.replaceAll("$", "\\$")}(?![\\w$])`);
  for (const match of code.matchAll(NAMED_IMPORT)) {
    if (match[4] !== specifier) continue;
    const start = match.index ?? 0;
    const { head, named } = clauseNames(match[2] ?? "");
    if (name === "default" && match[1] === "import" && head !== "") return start;
    if (!named.includes(name)) continue;
    const braces = match[0].indexOf("{");
    return start + braces + Math.max(0, match[0].slice(braces).search(word));
  }
  return undefined;
}

/** `text` with its comments blanked (line breaks kept), so offsets stay; string and template literals kept whole. */
function withoutComments(text: string): string {
  const parts: string[] = [];
  let kept = 0;
  let i = 0;
  while (i < text.length) {
    const char = text[i];
    if (char === '"' || char === "'" || char === "`") {
      let end = i + 1;
      while (end < text.length && text[end] !== char && (char === "`" || text[end] !== "\n")) {
        end += text[end] === "\\" ? 2 : 1;
      }
      i = end + 1;
    } else if (char === "/" && (text[i + 1] === "/" || text[i + 1] === "*")) {
      const close = text[i + 1] === "/" ? text.indexOf("\n", i) : text.indexOf("*/", i + 2);
      const end = close < 0 ? text.length : text[i + 1] === "/" ? close : close + 2;
      parts.push(text.slice(kept, i), text.slice(i, end).replace(/[^\n]/g, " "));
      kept = i = end;
    } else {
      i += 1;
    }
  }
  parts.push(text.slice(kept));
  return parts.join("");
}

/** Where the string literal of `specifier` first appears. */
function offsetOf(text: string, specifier: string): number {
  for (const quote of ['"', "'", "`"]) {
    const index = text.indexOf(`${quote}${specifier}${quote}`);
    if (index >= 0) return index;
  }
  return 0;
}

function lineColumn(text: string, offset: number): { line: number; column: number } {
  const before = text.slice(0, offset);
  const line = before.split("\n").length;
  return { line, column: [...before.slice(before.lastIndexOf("\n") + 1)].length + 1 };
}

/** The module served in place of one that does not compile (DMN-085): `compileError` and a component rendering it. */
export function standIn(error: CompileError): string {
  return [
    'import { createElement } from "react";',
    `export const compileError = ${JSON.stringify(error)};`,
    "export default function CompileError() {",
    `  return createElement("pre", { role: "alert", "data-compile-error": "" }, ${JSON.stringify(describeCompileError(error))});`,
    "}",
    "",
  ].join("\n");
}
