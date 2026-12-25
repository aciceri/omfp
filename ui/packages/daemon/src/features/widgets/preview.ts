/**
 * Compile the prospective modules in the workspace worker (DMN-1798). Only the source and its
 * relative imports matter here. Running a module belongs to the window after activation.
 */
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { RpcFailure } from "../../rpc.ts";
import { CompileFailure, compile, isCompiled, readExports, resolveRelative } from "./compile.ts";

type Problem = "missing" | "compile" | "limit" | "default";
function invalid(reason: Problem, index: number, error?: CompileFailure): never {
  const why = {
    missing: "cannot be read as a regular file",
    compile: "cannot compile with the window's import map",
    limit: "exceeds the preview budget of 64 files, 1 MiB or 1024 relative imports",
    default: "needs a default export",
  }[reason];
  const { line = null, column = null } = error?.error ?? {};
  throw new RpcFailure(
    "eval_failed",
    `Staged widget module ${index}${line === null ? "" : ` at line ${line}`} ${why}. The previous registrations are still active. Check the widget and its imports, then stage it again.`,
    Object.freeze({ stage: "widget", reason, index, line, column }),
  );
}

// Read at most one byte past the measured size, even if a writer appends or replaces the file.
function source(file: string, left: number, index: number) {
  try {
    const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile()) invalid("missing", index);
      if (stat.size > left) invalid("limit", index);
      const bytes = Buffer.alloc(stat.size + 1);
      if (readSync(fd, bytes, 0, bytes.length, 0) !== stat.size) invalid("missing", index);
      return bytes.subarray(0, stat.size);
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    if (error instanceof RpcFailure) throw error;
    invalid("missing", index);
  }
}

/** A temporary proof for one candidate. The owner calls it once just before installing the batch. */
export async function preview(entries: readonly string[], webDir?: string) {
  if (!entries.length) return;
  const roots = new Set(entries),
    files = new Set(roots);
  const same: (() => boolean)[] = [];
  let left = 1024 * 1024,
    imports = 0,
    index = 0;
  const exports = readExports(webDir);
  const resolve = (from: string, specifier: string) => {
    if (++imports > 1024) invalid("limit", index);
    const file = resolveRelative(from, specifier);
    if (file !== undefined) {
      files.add(file);
      same.push(() => resolveRelative(from, specifier) === file);
    }
    return file;
  };
  for (const path of files) {
    index++;
    if (files.size > 64) invalid("limit", index);
    if (!isCompiled(path) && !/\.m?js$/.test(path)) invalid("compile", index);
    const bytes = source(path, left, index);
    left -= bytes.length;
    const size = bytes.length,
      ordinal = index;
    const digest = Bun.SHA256.hash(bytes, "hex");
    same.push(() => Bun.SHA256.hash(source(path, size, ordinal), "hex") === digest);
    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      const js = await compile({ path, text, display: String(index), imports: resolve }, exports);
      if (roots.has(path) && !new Bun.Transpiler({ loader: "js" }).scan(js).exports.includes("default"))
        invalid("default", index);
    } catch (error) {
      if (error instanceof RpcFailure) throw error;
      invalid("compile", index, error instanceof CompileFailure ? error : undefined);
    }
  }
  return () => {
    try {
      return same.every((check) => check());
    } catch {
      return false;
    }
  };
}
