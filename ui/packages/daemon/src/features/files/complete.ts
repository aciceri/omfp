/**
 * Path completion on the daemon host (DMN-021): the child directories of a typed path, so a client can type a folder
 * path with completion even when it runs on another machine.
 */

import { existsSync, statSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { PathEntry } from "@omfp/protocol";

/** At most this many entries are returned. */
export const MAX_ENTRIES = 200;

/** `typed` with a leading `~` (alone or before `/`) replaced by `home`; `undefined` when it needs a home and has none. */
export function expandHome(typed: string, home: string | undefined): string | undefined {
  if (typed === "~") return home;
  if (typed.startsWith("~/")) return home === undefined ? undefined : join(home, typed.slice(2).replace(/^\/+/, ""));
  return typed;
}

/**
 * The directories completing `typed`: the children of `typed` when it ends with `/`, else the children of its parent
 * whose name starts with its last segment; a leading `~` is `home`. Hidden directories only when the typed segment
 * starts with `.`; links to directories count. Sorted by name, at most {@link MAX_ENTRIES}. Paths not absolute (after
 * `~`) and directories that cannot be read complete to nothing.
 */
export async function complete(typed: string, home: string | undefined): Promise<PathEntry[]> {
  const expanded = expandHome(typed, home);
  if (expanded === undefined) return [];
  // `join` drops the trailing `/` of `~/x/`: keep it, it says "list the children".
  const text = typed.endsWith("/") && !expanded.endsWith("/") ? `${expanded}/` : expanded;
  const slash = text.lastIndexOf("/");
  const [dir, prefix] =
    slash < 0 || typed === "~" ? [text, ""] : [slash === 0 ? "/" : text.slice(0, slash), text.slice(slash + 1)];
  if (!isAbsolute(dir)) return [];
  const names = await readdir(dir).catch(() => undefined);
  if (names === undefined) return [];
  const showHidden = prefix.startsWith(".");
  const entries: PathEntry[] = [];
  for (const name of names) {
    if (!name.startsWith(prefix) || (name.startsWith(".") && !showHidden)) continue;
    const path = join(dir, name);
    // `statSync` follows links.
    if (statSync(path, { throwIfNoEntry: false })?.isDirectory() !== true) continue;
    entries.push({ name, path, isGitRoot: existsSync(join(path, ".git")) });
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return entries.slice(0, MAX_ENTRIES);
}
