/**
 * The module loader of init files (#396). Bun's resolver plugins do not run in workers, and Bun caches modules by
 * path for the life of the worker, so the host loads an init file through a rewritten copy:
 *
 * - every import specifier Bun's scanner finds (`import … from`, `export … from`, `import "…"`, literal
 *   `import("…")`, `require("…")`) is rewritten in place to an absolute path, so the copy loads from anywhere;
 * - `@omfp/…` and `cordis` resolve from this package, so init files share the host's modules (one `Context`);
 * - relative and absolute imports of source files (`.ts`, `.tsx`, `.js`, … outside `node_modules`) point at copies
 *   made the same way, recursively, so the whole graph of the user's own modules loads fresh at every generation;
 * - bare package specifiers resolve from the importing file's folder, to the package's own file: packages are loaded
 *   once per host and not reloaded;
 * - `import.meta.url`, `.dir`, `.dirname`, `.path` and `.filename` become the original file's.
 *
 * Copies live under `<cacheDir>/<generation>/<original absolute path>`, with the original extension, and change only
 * string literals inside their lines: Bun's positions in a copy are the original's, and `describe` maps copy paths
 * back to the original files. Only code is rewritten (`literals.ts`): the same words inside a string, a template's
 * text, a regular expression or a comment stay as written. Limits: an import whose specifier is not a string literal
 * (`import(name)`) and `import.meta.resolve` resolve from the copy's folder.
 */

import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, extname, isAbsolute, join, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describeError } from "./errors.ts";
import { literalMask } from "./literals.ts";

/** This package's folder: where `@omfp/…` and `cordis` resolve from. */
const PACKAGE_DIR = fileURLToPath(new URL("../..", import.meta.url));

/** A string literal right after an import keyword: lead, quote, specifier. */
const SPECIFIER = /(\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)(["'])([^"'\r\n]+)\2/g;

const IMPORT_META = /\bimport\.meta\.(url|dirname|dir|filename|path)\b/g;

const LOADERS: Record<string, "ts" | "tsx" | "js" | "jsx"> = {
  ".ts": "ts",
  ".mts": "ts",
  ".cts": "ts",
  ".tsx": "tsx",
  ".js": "js",
  ".mjs": "js",
  ".cjs": "js",
  ".jsx": "jsx",
};

/** An error whose message already names the original file and position. */
class LoadError extends Error {
  override name = "LoadError";
}

/** Loads init files and their imports as fresh copies, one generation at a time. */
export class Loader {
  private generation = 0;
  private copies = new Map<string, string>();
  private readonly copyPaths: RegExp;
  private readonly copyFrames: RegExp;

  /** Empties `cacheDir`: the copies of an earlier host are stale. */
  constructor(private readonly cacheDir: string) {
    rmSync(cacheDir, { recursive: true, force: true });
    mkdirSync(cacheDir, { recursive: true });
    const escaped = cacheDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    this.copyPaths = new RegExp(`${escaped}/\\d+(?=/)`, "g");
    this.copyFrames = new RegExp(`${escaped}/\\d+(/[^\\s()]+?):(\\d+):(\\d+)`);
  }

  /** Starts a new generation: every module loaded from now on is a fresh copy; the previous copies are deleted. */
  next(): void {
    if (this.generation > 0) rmSync(this.generationDir(), { recursive: true, force: true });
    this.generation++;
    this.copies = new Map();
  }

  /** Imports `file` (absolute) through its copy of this generation. */
  async import(file: string): Promise<Record<string, unknown>> {
    const copy = this.copy(file);
    // The module is chosen at run time: a copy of a user's file.
    return (await import(copy)) as Record<string, unknown>;
  }

  /** The message of a load or apply error, with copy paths turned back into the original files. */
  describe(error: unknown): string {
    if (error instanceof LoadError) return error.message;
    const message = describeError(error, ({ file, line, column }) => `${this.original(file)}:${line}:${column}`);
    const frame = error instanceof Error ? error.stack?.match(this.copyFrames) : undefined;
    const at = frame ? `${frame[1]}:${frame[2]}:${frame[3]}` : undefined;
    const original = this.original(message);
    return at === undefined || original.includes(at) ? original : `${original} (at ${at})`;
  }

  private original(text: string): string {
    return text.replace(this.copyPaths, "");
  }

  private generationDir(): string {
    return join(this.cacheDir, String(this.generation));
  }

  /** Writes the copy of `file` (and of the user's modules it imports) once per generation; returns its path. */
  private copy(file: string): string {
    const known = this.copies.get(file);
    if (known !== undefined) return known;
    const target = join(this.generationDir(), file);
    this.copies.set(file, target);
    try {
      const source = readFileSync(file, "utf8");
      const imports = this.scan(source, file);
      const text = literalMask(source);
      const edits: { start: number; end: number; value: string }[] = [];
      for (const match of source.matchAll(SPECIFIER)) {
        const [whole, lead = "", , specifier = ""] = match;
        if (text[match.index] === 1 || !imports.has(specifier)) continue;
        const where = () => `${file}:${position(source, match.index + lead.length)}`;
        const value = JSON.stringify(this.resolve(specifier, file, where));
        edits.push({ start: match.index + lead.length, end: match.index + whole.length, value });
      }
      for (const match of source.matchAll(IMPORT_META)) {
        if (text[match.index] === 1) continue;
        const property = match[1] ?? "";
        const meta = property === "url" ? pathToFileURL(file).href : property.startsWith("dir") ? dirname(file) : file;
        edits.push({ start: match.index, end: match.index + match[0].length, value: JSON.stringify(meta) });
      }
      let rewritten = "";
      let at = 0;
      for (const edit of edits.sort((a, b) => a.start - b.start)) {
        rewritten += source.slice(at, edit.start) + edit.value;
        at = edit.end;
      }
      rewritten += source.slice(at);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, rewritten);
      return target;
    } catch (error) {
      this.copies.delete(file);
      if (error instanceof LoadError) throw error;
      throw new LoadError(`${file}: ${describeError(error)}`);
    }
  }

  /** The specifiers `source` really imports (type-only imports excluded). */
  private scan(source: string, file: string): Set<string> {
    const loader = LOADERS[extname(file)] ?? "ts";
    try {
      return new Set(new Bun.Transpiler({ loader }).scanImports(source).map((entry) => entry.path));
    } catch (error) {
      throw new LoadError(describeError(error, ({ line, column }) => `${file}:${line}:${column}`));
    }
  }

  /** Where `specifier`, imported by `from`, loads from. */
  private resolve(specifier: string, from: string, where: () => string): string {
    const shared = specifier.startsWith("@omfp/") || specifier === "cordis" || specifier.startsWith("cordis/");
    let resolved: string;
    try {
      resolved = Bun.resolveSync(specifier, shared ? PACKAGE_DIR : dirname(from));
    } catch (error) {
      throw new LoadError(`${where()}: ${describeError(error)}`);
    }
    const own = !shared && (specifier.startsWith(".") || isAbsolute(specifier));
    if (!own || !isAbsolute(resolved) || resolved.includes(`${sep}node_modules${sep}`)) return resolved;
    return extname(resolved) in LOADERS ? this.copy(resolved) : resolved;
  }
}

/** `line:column` (1-based) of `offset` in `source`. */
function position(source: string, offset: number): string {
  const before = source.slice(0, offset);
  const line = before.split("\n").length;
  return `${line}:${offset - before.lastIndexOf("\n")}`;
}
