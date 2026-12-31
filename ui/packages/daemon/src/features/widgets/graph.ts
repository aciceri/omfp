/**
 * The files a window module (a widget or a window-side init module) loads: its entry and every file its relative
 * imports reach, recursively (Bun's import scanner, type-only imports excluded). Their paths, sizes and modification
 * times make the module's version (DMN-985's folder version, over the import graph instead of a folder), which its URLs
 * carry, so a saved file is a new import in the windows (AGT-013). Scans and compiles are cached per file while its
 * size and modification time stay and each of its relative imports still resolves to the same file (or to none).
 */

import { readFileSync, statSync } from "node:fs";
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
  /** Its relative imports and the file each resolved to (`undefined`: none, its compile fails instead). */
  resolutions: { specifier: string; file: string | undefined }[];
  /** The resolved files. */
  imports: string[];
  /** Every file a relative import that did not resolve may name. */
  missing: string[];
}

interface Compiled {
  /** The file's scan when compiled: the compile is stale once a scan replaces it. */
  scan: Scanned;
  result: Promise<{ ok: true; module: string } | { ok: false; error: CompileError }>;
}

const SCANNED = new Set([".ts", ".tsx", ".mts", ".jsx", ".js", ".mjs"]);

/** `file` as it is now; `undefined` when it is missing or may not be looked at: its compile says which (DMN-1716). */
function stamped(file: string) {
  try {
    return statSync(file, { throwIfNoEntry: false });
  } catch {
    return undefined;
  }
}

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
      const stamp = stamped(file);
      hasher.update(`${file}\0${stamp?.size ?? -1}\0${stamp?.mtimeMs ?? -1}\n`);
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
    const scan = this.#scan(file);
    const cached = this.#compiles.get(file);
    if (scan !== undefined && cached?.scan === scan) return cached.result;
    const result = compileFile(file, display, this.exports()).then(
      (module) => ({ ok: true as const, module }),
      (error: unknown) => {
        if (error instanceof CompileFailure) return { ok: false as const, error: error.error };
        throw error;
      },
    );
    if (scan !== undefined) this.#compiles.set(file, { scan, result });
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

  /** `file`'s scan, again when the file changed or one of its relative imports resolves differently. */
  #scan(file: string): Scanned | undefined {
    const stamp = stamped(file);
    if (stamp === undefined || !stamp.isFile()) return undefined;
    const cached = this.#scans.get(file);
    const fresh = cached?.size === stamp.size && cached.mtimeMs === stamp.mtimeMs;
    const resolutions = fresh
      ? cached.resolutions.map(({ specifier }) => ({ specifier, file: resolveRelative(file, specifier) }))
      : this.#relativeImports(file).map((specifier) => ({ specifier, file: resolveRelative(file, specifier) }));
    if (fresh && resolutions.every(({ file: resolved }, index) => resolved === cached.resolutions[index]?.file)) {
      return cached;
    }
    const scanned = {
      size: stamp.size,
      mtimeMs: stamp.mtimeMs,
      resolutions,
      imports: resolutions.flatMap(({ file: resolved }) => resolved ?? []),
      missing: resolutions.flatMap(({ specifier, file: resolved }) =>
        resolved === undefined ? relativeCandidates(file, specifier) : [],
      ),
    };
    this.#scans.set(file, scanned);
    return scanned;
  }

  /** The relative specifiers `file` imports (none when it is no script or does not parse; its compile says why). */
  #relativeImports(file: string): string[] {
    if (!SCANNED.has(extname(file))) return [];
    try {
      const loader = extname(file) === ".jsx" ? "jsx" : extname(file) === ".tsx" ? "tsx" : "ts";
      return new Bun.Transpiler({ loader })
        .scanImports(readFileSync(file, "utf8"))
        .map(({ path }) => path)
        .filter((specifier) => specifier.startsWith("./") || specifier.startsWith("../"));
    } catch {
      return [];
    }
  }
}
