/**
 * Path completion on the daemon host (DMN-1464): the child directories of a typed path, so a client can type a folder
 * path with completion even when it runs on another machine.
 */

import type { Dirent } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { PathEntry } from "@omfp/protocol";
import { checkAll, TopN } from "./select.ts";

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
export async function complete(
  typed: string,
  home: string | undefined,
  marksRoot?: (path: string) => Promise<boolean>,
): Promise<PathEntry[]> {
  const expanded = expandHome(typed, home);
  if (expanded === undefined) return [];
  // `join` drops the trailing `/` of `~/x/`: keep it, it says "list the children".
  const text = typed.endsWith("/") && !expanded.endsWith("/") ? `${expanded}/` : expanded;
  const slash = text.lastIndexOf("/");
  const [dir, prefix] =
    slash < 0 || typed === "~" ? [text, ""] : [slash === 0 ? "/" : text.slice(0, slash), text.slice(slash + 1)];
  if (!isAbsolute(dir)) return [];
  const children = await readdir(dir, { withFileTypes: true }).catch(() => undefined);
  if (children === undefined) return [];
  const showHidden = prefix.startsWith(".");
  // Plain files are told apart by their entry, without a check on disk.
  const candidates = children.filter(
    (child) => child.name.startsWith(prefix) && (showHidden || !child.name.startsWith(".")) && !child.isFile(),
  );
  const byName = (a: Dirent, b: Dirent) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  const entries: PathEntry[] = [];
  // The next names by order, a bounded batch at a time, until enough of them are directories: never every child
  // sorted, never every child checked on disk.
  let after: string | undefined;
  while (entries.length < MAX_ENTRIES) {
    const batch = new TopN<Dirent>(MAX_ENTRIES, byName);
    for (const child of candidates) if (after === undefined || child.name > after) batch.offer(child);
    if (batch.items.length === 0) break;
    const found = await checkAll(batch.items, async (child) => {
      const path = join(dir, child.name);
      // A link counts when it leads to a directory; an entry of unknown type is checked too.
      const directory =
        child.isDirectory() ||
        (await stat(path).then(
          (info) => info.isDirectory(),
          () => false,
        ));
      if (!directory) return undefined;
      return { name: child.name, path, isVcsRoot: false };
    });
    for (const entry of found) if (entry !== undefined) entries.push(entry);
    if (batch.offered <= batch.items.length) break;
    after = batch.items.at(-1)?.name;
  }
  const result = entries.slice(0, MAX_ENTRIES);
  if (marksRoot !== undefined) {
    await checkAll(result, async (entry) => {
      entry.isVcsRoot = await marksRoot(entry.path);
    });
  }
  return result;
}
