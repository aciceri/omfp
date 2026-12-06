/**
 * Finding files of a workspace by a bare or partial name (DMN-1472): `theme.ts` or `src/theme.ts` when the path as
 * given does not exist, or a fuzzy subsequence. Each version control tree supplies its inventory; plain
 * directories are walked. Files a thread's tool cards name rank first among candidates that match alike.
 */

import { realpathSync } from "node:fs";
import { stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import type { ThreadState } from "@omfp/core";
import type { FileCandidate, FileCandidates, FileMatch } from "@omfp/protocol";
import { pathIn, tryVcs } from "../../workspace/vcs.ts";
import { resolve } from "./files.ts";
import { checkAll, TopN } from "./select.ts";
import { plainFileBatches, WorkspaceTreeCache } from "./trees.ts";

const treeCache = new WorkspaceTreeCache();

/** At most this many candidates are returned. */
export const MAX_CANDIDATES = 50;

const MATCH_ORDER: Record<FileMatch, number> = { exact: 0, suffix: 1, basename: 2, fuzzy: 3 };

/** One file of the workspace: its path relative to the folder and, in a tree, its root name and inner path. */
interface Listed {
  path: string;
  tree?: { name: string; inside: string };
}

/** How `path` matches `query` (both relative, `/`-separated); `inside` is the path in its working tree. */
function matches(query: string, path: string, inside: string | undefined): FileMatch | undefined {
  if (path === query || inside === query) return "exact";
  if (query.includes("/") && path.endsWith(query) && path.slice(0, -query.length).endsWith("/")) return "suffix";
  const name = query.slice(query.lastIndexOf("/") + 1);
  return path.slice(path.lastIndexOf("/") + 1) === name ? "basename" : undefined;
}

/** `query` is lowercased without whitespace: its characters in order within `path`, case-insensitive. */
function fuzzyMatches(query: string, path: string): boolean {
  const lower = path.toLowerCase();
  let at = 0;
  for (const letter of query) {
    at = lower.indexOf(letter, at);
    if (at < 0) return false;
    at += letter.length;
  }
  return true;
}

/** `path:50-80`, `path:raw:5` (read selectors) without the selector. */
function withoutSelector(path: string): string {
  let rest = path;
  for (;;) {
    const colon = rest.lastIndexOf(":");
    if (colon <= 0) return rest;
    const tail = rest.slice(colon + 1);
    if (tail !== "raw" && !/^[0-9+,-]+$/.test(tail)) return rest;
    rest = rest.slice(0, colon);
  }
}

/** The file a hashline `edit` input targets: its first `[path#TAG]` header. */
function editHeader(input: string): string | undefined {
  for (const line of input.split("\n")) {
    const header = /^\[([^#]+)#[A-Za-z0-9]{4}\]/.exec(line);
    if (header?.[1] !== undefined) return header[1];
  }
  return undefined;
}

function field(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>)[key] : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/** Adds the paths one tool card names: from its arguments and, for searches, its result's `details`. */
function cardPaths(name: string, args: unknown, details: unknown, named: Set<string>): void {
  const add = (path: string | undefined) => {
    if (path !== undefined && path !== "") named.add(path);
  };
  switch (name) {
    case "read": {
      const path = text(field(args, "path"));
      if (path !== undefined && !path.includes("://")) add(withoutSelector(path));
      return;
    }
    case "edit": {
      const input = text(field(args, "input"));
      add(text(field(args, "path")) ?? (input === undefined ? undefined : editHeader(input)));
      return;
    }
    case "write":
      add(text(field(args, "path")));
      return;
    case "grep":
    case "glob":
    case "find": {
      const matched = field(details, "fileMatches");
      if (Array.isArray(matched)) for (const file of matched) add(text(field(file, "path")));
      const files = field(details, "files");
      if (Array.isArray(files)) for (const file of files) add(text(file));
      return;
    }
  }
}

/** How many of a thread's latest tool runs and transcript messages are read for the files they name. */
export const NAMED_SCAN = 1_000;

/**
 * The file paths the tool cards of a thread name: the path of `read`, `edit` and `write`, and each file of `grep`,
 * `glob` and `find` results, as the agent wrote them (relative to the workspace folder or absolute). Only the latest
 * {@link NAMED_SCAN} tool runs and transcript messages are read: a ranking hint, bounded work on long threads.
 */
export function namedFiles(state: ThreadState): Set<string> {
  const named = new Set<string>();
  for (const run of state.tools.slice(-NAMED_SCAN)) {
    cardPaths(run.tool_name, run.args, field(run.result, "details"), named);
  }
  for (const { message } of state.transcript.slice(-NAMED_SCAN)) {
    const role = field(message, "role");
    if (role === "assistant") {
      const blocks = field(message, "content");
      if (!Array.isArray(blocks)) continue;
      for (const block of blocks) {
        if (field(block, "type") === "toolCall") {
          cardPaths(text(field(block, "name")) ?? "", field(block, "arguments"), undefined, named);
        }
      }
    } else if (role === "toolResult") {
      cardPaths(text(field(message, "toolName")) ?? "", undefined, field(message, "details"), named);
    }
  }
  return named;
}

/** `path` without empty and `.` components, `/`-separated. */
function relativeText(path: string): string {
  return path
    .split("/")
    .filter((part) => part !== "" && part !== ".")
    .join("/");
}

function canonical(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}

/**
 * Mentioned paths as paths relative to the workspace folder: relative ones as they are, absolute ones inside the folder
 * or inside a top-level folder's target (`<folder>/<rest>`); others dropped.
 */
function mentionedIn(
  folder: string,
  folders: readonly { name: string; path: string }[],
  mentioned: Set<string>,
): Set<string> {
  const roots = [folder, canonical(folder)].filter((root): root is string => root !== undefined);
  const targets = folders.flatMap(({ name, path }) => {
    const target = canonical(path);
    return target === undefined ? [] : [{ name, target }];
  });
  const under = (path: string, root: string) => (path.startsWith(`${root}/`) ? path.slice(root.length + 1) : undefined);
  const found = new Set<string>();
  for (const path of mentioned) {
    if (!isAbsolute(path)) {
      found.add(relativeText(path));
      continue;
    }
    for (const root of roots) {
      const rest = under(path, root);
      if (rest !== undefined) {
        found.add(relativeText(rest));
        break;
      }
    }
    for (const { name, target } of targets) {
      const rest = under(path, target);
      if (rest !== undefined) found.add(relativeText(`${name}/${rest}`));
    }
  }
  return found;
}

/** The nearest inventory scope containing this directory, if any. */
function treeScope(path: string, scopes: ReadonlySet<string>): string | undefined {
  for (let dir = path; ; dir = dirname(dir)) {
    if (scopes.has(dir)) return dir;
    if (dir === ".") return undefined;
  }
}

/** Read each tree's live inventory. An enclosing tree cannot reintroduce a nested tree's ignored files. */
async function inventory(folder: string, cache: WorkspaceTreeCache) {
  const { entries, links, plainScopes } = await cache.get(folder);
  const scopes = new Set([...entries.map(({ path }) => path), ...plainScopes]);
  const listed: Listed[] = [];
  for (const { path, provider, root, fromRoot } of entries) {
    const name = basename(root);
    for (const file of (await tryVcs(() => provider.files(root))) ?? []) {
      if (typeof file !== "string" || isAbsolute(file) || file.split("/").includes("..")) continue;
      const local = pathIn(join(root, fromRoot), join(root, file));
      if (!local) continue;
      const shown = join(path, local);
      if (treeScope(dirname(shown), scopes) === path) {
        listed.push({ path: shown, tree: { name, inside: join(fromRoot, local) } });
      }
    }
  }
  const plain = new Set(plainScopes);
  const batches =
    plain.size === 0
      ? plainFileBatches(folder, scopes)
      : plainFileBatches(folder, new Set(), (dir) => {
          const scope = treeScope(dir, scopes);
          return scope === undefined || plain.has(scope);
        });
  for await (const files of batches) {
    for (const path of files) listed.push({ path });
  }
  return { listed, links };
}

/**
 * The files of the workspace `folder` that `query` names (DMN-1472), best first: the exact path (relative to the
 * folder or to its version control tree), then paths ending with the query, then files with its name, then (with `fuzzy`)
 * case-insensitive subsequences, whitespace ignored (an empty query lists files); among equal matches, files in
 * `mentioned` first, then shallower paths. At most {@link MAX_CANDIDATES}. Strict lookup resolves the query as a path
 * and names no file for an absolute path outside the folder (DMN-312).
 */
export async function findFile(
  folder: string,
  rawQuery: string,
  mentioned: Set<string>,
  fuzzy: boolean,
  cache = treeCache,
): Promise<FileCandidates> {
  let query = rawQuery.trim();
  if (!fuzzy) {
    const resolved = resolve(folder, query);
    if ("outside" in resolved) return { candidates: [], truncated: false };
    query = relativeText(resolved.inside);
  }
  const fuzzyQuery = fuzzy ? query.replace(/\s+/g, "").toLowerCase() : undefined;
  const { listed, links } = await inventory(folder, cache);
  const mentionedPaths = mentionedIn(folder, links, mentioned);
  // Files listed but gone (a tracked file deleted from the working tree) are learned while picking the best ones.
  const missing = new Set<string>();
  for (;;) {
    const best = new TopN<FileCandidate>(MAX_CANDIDATES + 1, rank);
    const seen = new Set<string>();
    for (const file of listed) {
      if (seen.has(file.path) || missing.has(file.path)) continue;
      seen.add(file.path);
      const inside = file.tree?.inside;
      const match =
        matches(query, file.path, inside) ??
        (fuzzyQuery !== undefined && fuzzyMatches(fuzzyQuery, file.path) ? "fuzzy" : undefined);
      if (match === undefined) continue;
      best.offer({
        path: file.path,
        ...(file.tree === undefined ? {} : { root: file.tree.name }),
        match,
        mentioned: mentionedPaths.has(file.path) || (inside !== undefined && mentionedPaths.has(inside)),
      });
    }
    // Only the picked files are checked on disk, a few at a time.
    const files = await checkAll(best.items, (candidate) =>
      stat(join(folder, candidate.path)).then(
        (info) => info.isFile(),
        () => false,
      ),
    );
    const gone = best.items.filter((_, at) => files[at] !== true);
    for (const candidate of gone) missing.add(candidate.path);
    // Another pass only when a gone file took the place of one left out.
    if (gone.length === 0 || best.offered === best.items.length) {
      const kept = best.items.filter((_, at) => files[at] === true);
      return { candidates: kept.slice(0, MAX_CANDIDATES), truncated: kept.length > MAX_CANDIDATES };
    }
  }
}

/** The candidates' order: match, then the files the thread names, then shallower paths, then by path. */
function rank(a: FileCandidate, b: FileCandidate): number {
  return (
    MATCH_ORDER[a.match] - MATCH_ORDER[b.match] ||
    Number(b.mentioned) - Number(a.mentioned) ||
    depth(a.path) - depth(b.path) ||
    (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
  );
}

function depth(path: string): number {
  let slashes = 0;
  for (let at = path.indexOf("/"); at >= 0; at = path.indexOf("/", at + 1)) slashes++;
  return slashes;
}
