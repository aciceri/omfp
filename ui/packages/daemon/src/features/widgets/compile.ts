/**
 * Widget and window modules to browser ES modules (DMN-972, DMN-973, after the Rust daemon's `widgets/compile.rs`):
 * types stripped and JSX on the automatic runtime (`react/jsx-runtime`, resolved by the window's import map) by
 * `Bun.build` on the one file, every import left as written, an inline source map, no down-levelling. A file fails on a
 * syntax error, on an import that is neither relative (`./`, `../`, to a file that exists) nor in the import map, and on
 * a name the bundle's module does not export (with the bundle's `widget-exports.json`); a failing module is replaced by
 * a stand-in that exports `compileError` and renders it. A card's one-file widget (`widgets.compile`, PRT-225) compiles
 * as `card.tsx` under the same rules, without relative imports.
 */

import { existsSync, readFileSync, type Stats, statSync } from "node:fs";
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

/** `file` as it is now; `undefined` when it is missing or may not be looked at: its compile says which (DMN-1718). */
export function statOf(file: string): Stats | undefined {
  try {
    return statSync(file, { throwIfNoEntry: false });
  } catch {
    return undefined;
  }
}

/** The file a relative import `specifier` of `from` names: the first of its {@link relativeCandidates} that exists. */
export function resolveRelative(from: string, specifier: string): string | undefined {
  return relativeCandidates(from, specifier).find((candidate) => statOf(candidate)?.isFile() === true);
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

/** What every build of a module shares: a browser ES module importing every module as written. */
const BUILD = {
  external: ["*"],
  format: "esm",
  target: "browser",
  minify: false,
  throw: false,
  jsx: { runtime: "automatic", importSource: "react", development: false },
  define: { "process.env.NODE_ENV": JSON.stringify("production") },
} satisfies Partial<Bun.BuildConfig>;

async function compile(source: Source, exports: Exports | undefined): Promise<string> {
  const { path, display, text } = source;
  const loader = extname(path) === ".jsx" ? "jsx" : extname(path) === ".tsx" ? "tsx" : "ts";
  let scanned: { path: string; kind: string }[] | undefined;
  try {
    scanned = new Bun.Transpiler({ loader }).scanImports(text);
  } catch {
    // A file the scanner cannot parse: the build below says where.
  }
  const importError = scanned === undefined ? undefined : await checkImports(source, scanned, exports);
  if (importError !== undefined) throw new CompileFailure(importError);
  const result = await Bun.build({ ...BUILD, entrypoints: [path], files: { [path]: text }, sourcemap: "inline" });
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
async function checkImports(
  source: Source,
  scanned: readonly { path: string; kind: string }[],
  exports: Exports | undefined,
): Promise<CompileError | undefined> {
  const errors: { offset: number; message: string }[] = [];
  for (const { path: specifier, kind } of scanned) {
    // The JSX runtime the scanner reports for JSX itself (the dev runtime under NODE_ENV=development or test).
    if (kind === "require-call" && /^react(\/jsx-(dev-)?runtime)?$/.test(specifier)) continue;
    const reason = specifierError(source, specifier);
    if (reason !== undefined) errors.push({ offset: offsetOf(source.text, specifier), message: reason });
  }
  if (exports !== undefined) errors.push(...(await nameErrors(source, exports)));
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

/** The namespace of the stand-ins a name check loads for the import-map modules. */
const STAND_INS = "omfp-exports";

/** Bun's error for a name a stand-in does not export. */
const NO_EXPORT = /^No matching export in "omfp-exports:\/(.+)\.js" for import "(.+)"$/;

/**
 * Names the module imports or re-exports from import-map modules that they do not export: what Bun reports building
 * it against stand-ins exporting exactly `exports`. Its parser decides what an import is: none in comments, strings or
 * template literals, no type-only one, and no unused one, which the compiled module does not import either.
 */
async function nameErrors(source: Source, exports: Exports): Promise<{ offset: number; message: string }[]> {
  const specifiers = [...exports.keys()].map((specifier) => specifier.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&"));
  const plugin: Bun.BunPlugin = {
    name: STAND_INS,
    setup(build) {
      build.onResolve({ filter: new RegExp(`^(?:${specifiers.join("|")})$`) }, ({ path }) => ({
        path: `/${path}.js`,
        namespace: STAND_INS,
      }));
      build.onLoad({ filter: /.*/, namespace: STAND_INS }, ({ path }) => {
        const names = [...(exports.get(path.slice(1, -3)) ?? [])].map((name) => `stub as ${JSON.stringify(name)}`);
        return { loader: "js", contents: `const stub = 0;\nexport { ${names.join(", ")} };\n` };
      });
    },
  };
  const { path, text } = source;
  const result = await Bun.build({ ...BUILD, entrypoints: [path], files: { [path]: text }, plugins: [plugin] });
  const lines = text.split("\n");
  return result.logs.flatMap((log) => {
    const [, specifier, name] = NO_EXPORT.exec(log.message) ?? [];
    const position = log.position;
    if (specifier === undefined || name === undefined || position === null) return [];
    const lineStart = lines.slice(0, position.line - 1).reduce((offset, line) => offset + line.length + 1, 0);
    return [
      {
        offset: lineStart + Math.max(0, position.column - 1),
        message: name === "default" ? `${specifier} has no default export` : `${specifier} has no export named ${name}`,
      },
    ];
  });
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

/** The module served in place of one that does not compile (DMN-973): `compileError` and a component rendering it. */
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
