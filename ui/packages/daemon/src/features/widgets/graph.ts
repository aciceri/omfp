/**
 * The files a window module (a widget or a window-side init module) loads: its entry and every file its relative
 * imports reach, recursively (Bun's import scanner, type-only imports excluded). Their paths, sizes and modification
 * times make the module's version (DMN-082's folder version, over the import graph instead of a folder), which its URLs
 * carry, so a saved file is a new import in the windows (AGT-013). Scans and compiles are cached per file while its
 * size and modification time stay and none of the files its unresolved relative imports may name has appeared.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { extname } from "node:path";
import {
  type CompileError,
  CompileFailure,
  compileFile,
  type Exports,
  isCompiled,
  relativeCandidates,
  resolveRelative,
} from "./compile.ts";

/** A file as last seen. */
interface Stamp {
  size: number;
  mtimeMs: number;
}

interface Scanned extends Stamp {
  /** The files its relative imports name, resolved; a missing one is left out (its compile fails instead). */
  imports: string[];
  /** Every file a relative import that did not resolve may name: the scan is stale once one exists. */
  missing: string[];
}

interface Compiled extends Stamp {
  result: Promise<{ ok: true; module: string } | { ok: false; error: CompileError }>;
  /** The file's {@link Scanned.missing} when compiled. */
  missing: string[];
}

const SCANNED = new Set([".ts", ".tsx", ".mts", ".jsx", ".js", ".mjs"]);

/** Scans and compiles of module files, cached by size and modification time. */
export class ModuleFiles {
  readonly #scans = new Map<string, Scanned>();
  readonly #compiles = new Map<string, Compiled>();

  constructor(private readonly exports: () => Exports | undefined) {}

  /** The files of the graph of `entry` (itself first); empty when `entry` does not exist. */
  graph(entry: string): string[] {
    const seen = new Set<string>();
    const visit = (file: string) => {
      if (seen.has(file)) return;
      const scanned = this.#scan(file);
      if (scanned === undefined) return;
      seen.add(file);
      for (const imported of scanned.imports) visit(imported);
    };
    visit(entry);
    return [...seen];
  }

  /** The version of a graph: a hash of every file's path, size and modification time, plus `extra`. */
  version(files: readonly string[], extra = ""): string {
    const hasher = new Bun.CryptoHasher("sha256");
    for (const file of files) {
      const stamp = statSync(file, { throwIfNoEntry: false });
      hasher.update(`${file}\0${stamp?.size ?? -1}\0${stamp?.mtimeMs ?? -1}\n`);
      for (const missing of this.#scans.get(file)?.missing ?? []) {
        hasher.update(`${missing}\0${existsSync(missing)}\n`);
      }
    }
    hasher.update(extra);
    return hasher.digest("hex").slice(0, 16);
  }

  /** The files the unresolved relative imports of `files` may name (as last scanned). */
  missing(files: readonly string[]): string[] {
    return files.flatMap((file) => this.#scans.get(file)?.missing ?? []);
  }

  /** The compiled `file` (`display` names it in errors), or why it does not compile. */
  compile(file: string, display: string): Compiled["result"] {
    const stamp = statSync(file, { throwIfNoEntry: false });
    const cached = this.#compiles.get(file);
    const fresh = stamp !== undefined && cached?.size === stamp.size && cached.mtimeMs === stamp.mtimeMs;
    if (fresh && !cached.missing.some((path) => existsSync(path))) return cached.result;
    const result = compileFile(file, display, this.exports()).then(
      (module) => ({ ok: true as const, module }),
      (error: unknown) => {
        if (error instanceof CompileFailure) return { ok: false as const, error: error.error };
        throw error;
      },
    );
    if (stamp !== undefined) {
      const missing = this.#scan(file)?.missing ?? [];
      this.#compiles.set(file, { size: stamp.size, mtimeMs: stamp.mtimeMs, result, missing });
    }
    return result;
  }

  /** The first compile error of the compiled files of `files`, in order. */
  async firstError(files: readonly string[], display: (file: string) => string): Promise<CompileError | undefined> {
    for (const file of files) {
      if (!isCompiled(file)) continue;
      const result = await this.compile(file, display(file));
      if (!result.ok) return result.error;
    }
    return undefined;
  }

  #scan(file: string): Scanned | undefined {
    const stamp = statSync(file, { throwIfNoEntry: false });
    if (stamp === undefined || !stamp.isFile()) return undefined;
    const cached = this.#scans.get(file);
    const fresh = cached?.size === stamp.size && cached.mtimeMs === stamp.mtimeMs;
    if (fresh && !cached.missing.some((path) => existsSync(path))) return cached;
    let imports: string[] = [];
    let missing: string[] = [];
    if (SCANNED.has(extname(file))) {
      try {
        const loader = extname(file) === ".jsx" ? "jsx" : extname(file) === ".tsx" ? "tsx" : "ts";
        const relative = new Bun.Transpiler({ loader })
          .scanImports(readFileSync(file, "utf8"))
          .map(({ path }) => path)
          .filter((specifier) => specifier.startsWith("./") || specifier.startsWith("../"));
        for (const specifier of relative) {
          const resolved = resolveRelative(file, specifier);
          if (resolved === undefined) missing.push(...relativeCandidates(file, specifier));
          else imports.push(resolved);
        }
      } catch {
        // A file that does not parse imports nothing here; its compile says why.
        imports = [];
        missing = [];
      }
    }
    const scanned = { size: stamp.size, mtimeMs: stamp.mtimeMs, imports, missing };
    this.#scans.set(file, scanned);
    return scanned;
  }
}
