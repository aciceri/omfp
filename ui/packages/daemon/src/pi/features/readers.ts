/**
 * The file readers of a thread's workspace (`ctx.agents.reader`), thread side: which local paths of `read` go to a
 * reader instead of pi's own read. A path is `<file>` or `<file>:<selector>`, `<file>` an existing file (relative to
 * the thread's folder, `~/…`, absolute or `local://…`) whose name ends with an extension a reader declares; the
 * selector, everything after the first `:` that ends such a file, names something inside it (an archive member, a
 * table, a jq filter). A path that names an existing file as a whole is never split: `c.zip:odd` is that file. The
 * longest matching extension wins (`.tar.gz` over `.gz`), and an extension two readers declare goes to the first by
 * name. `uris.ts` sends the read to the kernel (`agents.read_file`).
 */

import { statSync } from "node:fs";
import { homedir } from "node:os";
import { resolve, sep } from "node:path";
import type { DeclaredReader } from "../../contracts.ts";

/** A path a reader reads. */
export interface ReaderTarget {
  /** The reader's name. */
  reader: string;
  /** The file's absolute path. */
  path: string;
  /** What the path names inside the file; absent for the file itself. */
  selector?: string;
}

/** The `local://` prefix, mapped to the thread's artifacts folder. */
const LOCAL = "local://";

/** The workspace's readers by extension, read when the thread's session starts. */
export class FileReaders {
  /** Reader name by extension (lowercase, with its dot), longest extensions first. */
  readonly #byExtension: [string, string][];
  readonly #readers: DeclaredReader[];

  constructor(readers: readonly DeclaredReader[] = []) {
    this.#readers = [...readers].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const owners = new Map<string, string>();
    for (const reader of this.#readers) {
      for (const extension of reader.extensions) if (!owners.has(extension)) owners.set(extension, reader.name);
    }
    this.#byExtension = [...owners].sort(([a], [b]) => b.length - a.length);
  }

  get size(): number {
    return this.#readers.length;
  }

  /**
   * The reader target of `path` as `read` got it, resolved against `cwd` (`local://` against `localDir`); `undefined`
   * when no existing file with a declared extension starts it.
   */
  match(path: string, cwd: string, localDir: string): ReaderTarget | undefined {
    if (this.#byExtension.length === 0) return undefined;
    const whole = this.#target(path, undefined, cwd, localDir);
    if (whole !== undefined) return whole;
    // A file whose name holds a colon reads as it is.
    const literal = absolute(path, cwd, localDir);
    if (literal !== undefined && isFile(literal)) return undefined;
    for (let colon = path.indexOf(":"); colon > 0; colon = path.indexOf(":", colon + 1)) {
      // `local://…` and other `<scheme>://` prefixes are no file ending.
      if (path.startsWith("//", colon + 1)) continue;
      const selector = path.slice(colon + 1);
      const target = this.#target(path.slice(0, colon), selector === "" ? undefined : selector, cwd, localDir);
      if (target !== undefined) return target;
    }
    return undefined;
  }

  /** What `read`'s description says about the readers; empty without any. */
  note(): string {
    if (this.#readers.length === 0) return "";
    const owned = new Map<string, string[]>();
    for (const [extension, name] of this.#byExtension) owned.set(name, [...(owned.get(name) ?? []), extension]);
    const lines = this.#readers
      .filter((reader) => owned.has(reader.name))
      .map((reader) => {
        const extensions = (owned.get(reader.name) ?? []).sort().map((extension) => `\`${extension}\``);
        return `- ${extensions.join(", ")}: ${reader.description}`;
      });
    return (
      "This workspace reads these file types with its readers instead of as plain text; `<file>:<selector>` reads " +
      "something inside the file (the forms each takes are below), `offset`/`limit` page the answer, and " +
      "`raw: true` reads the file itself as usual:\n" +
      lines.join("\n")
    );
  }

  /** `file` as a target when it ends with a declared extension and is an existing file. */
  #target(file: string, selector: string | undefined, cwd: string, localDir: string): ReaderTarget | undefined {
    const lower = file.toLowerCase();
    const owner = this.#byExtension.find(([extension]) => lower.endsWith(extension));
    if (owner === undefined) return undefined;
    const path = absolute(file, cwd, localDir);
    if (path === undefined || !isFile(path)) return undefined;
    return { reader: owner[1], path, ...(selector === undefined ? {} : { selector }) };
  }
}

/** Whether `path` is an existing file. */
function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** `file` made absolute as pi's `read` does (`@` stripped, `~` expanded) and `local://` mapped; outside it, none. */
function absolute(file: string, cwd: string, localDir: string): string | undefined {
  if (file.startsWith(LOCAL)) {
    const path = resolve(localDir, file.slice(LOCAL.length));
    return path === localDir || path.startsWith(localDir + sep) ? path : undefined;
  }
  const bare = file.startsWith("@") ? file.slice(1) : file;
  if (bare === "~" || bare.startsWith("~/")) return resolve(homedir(), bare.slice(2));
  return resolve(cwd, bare);
}
