/**
 * Finding files of a workspace by a bare or partial name (DMN-092): `theme.ts` or `src/theme.ts` when the path as
 * given does not exist, or a fuzzy subsequence. The files are those git lists in the git working trees among the
 * workspace folder and its top-level folders (tracked, plus untracked ones not ignored) and the other files of the
 * folder; files a thread's tool cards name rank first among candidates that match alike.
 */

import { existsSync, realpathSync, statSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { basename, isAbsolute, join } from "node:path";
import type { ThreadState } from "@omfp/core";
import type { FileCandidate, FileCandidates, FileMatch } from "@omfp/protocol";
import { topLevelFolders } from "../../kernel/workspaces.ts";
import { resolve } from "./files.ts";
import { listFiles } from "./git.ts";

/** At most this many candidates are returned. */
export const MAX_CANDIDATES = 50;

const MATCH_ORDER: Record<FileMatch, number> = { exact: 0, suffix: 1, basename: 2, fuzzy: 3 };

/** One file of the workspace: its path relative to the folder and, in a git working tree, its name and inner path. */
interface Listed {
  path: string;
  repo?: { name: string; inside: string };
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

/**
 * The non-hidden files of `dir` (relative to it, `/`-separated), with those of its subfolders when `deep`; links
 * inside `dir` are not followed (a link is listed as a file).
 */
async function folderFiles(dir: string, deep: boolean): Promise<string[]> {
  const files: string[] = [];
  const pending = [""];
  for (let relative = pending.pop(); relative !== undefined; relative = pending.pop()) {
    const entries = await readdir(join(dir, relative), { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const path = relative === "" ? entry.name : `${relative}/${entry.name}`;
      if (entry.isDirectory()) {
        if (deep) pending.push(path);
      } else {
        files.push(path);
      }
    }
  }
  return files;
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

/**
 * The file paths the tool cards of a thread name: the path of `read`, `edit` and `write`, and each file of `grep`,
 * `glob` and `find` results, as the agent wrote them (relative to the workspace folder or absolute).
 */
export function namedFiles(state: ThreadState): Set<string> {
  const named = new Set<string>();
  for (const run of state.tools) cardPaths(run.tool_name, run.args, field(run.result, "details"), named);
  for (const { message } of state.transcript) {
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
function mentionedIn(folder: string, folders: { name: string; path: string }[], mentioned: Set<string>): Set<string> {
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

/** The files git lists in the working tree `dir`, as `prefix` + their path, named `name`; `undefined` for no tree. */
async function listedByGit(dir: string, name: string, prefix: string): Promise<Listed[] | undefined> {
  if (!existsSync(join(dir, ".git"))) return undefined;
  const files = await listFiles(dir);
  return files?.map((inside) => ({ path: `${prefix}${inside}`, repo: { name, inside } }));
}

/**
 * The files of the workspace `folder` that `query` names (DMN-092), best first: the exact path (relative to the
 * folder or to a git working tree), then paths ending with the query, then files with its name, then (with `fuzzy`)
 * case-insensitive subsequences, whitespace ignored (an empty query lists files); among equal matches, files in
 * `mentioned` first, then shallower paths. At most {@link MAX_CANDIDATES}. Strict lookup resolves the query as a path
 * and names no file for an absolute path outside the folder (DMN-312).
 */
export async function findFile(
  folder: string,
  rawQuery: string,
  mentioned: Set<string>,
  fuzzy: boolean,
): Promise<FileCandidates> {
  let query = rawQuery.trim();
  if (!fuzzy) {
    const resolved = resolve(folder, query);
    if ("outside" in resolved) return { candidates: [], truncated: false };
    query = relativeText(resolved.inside);
  }
  const fuzzyQuery = fuzzy ? query.replace(/\s+/g, "").toLowerCase() : undefined;
  const folders = topLevelFolders(folder);
  // The workspace folder as a working tree lists its folders' files too, except those of nested working trees.
  const own = await listedByGit(folder, basename(canonical(folder) ?? folder), "");
  const listed: Listed[] = own ?? (await folderFiles(folder, false)).map((path) => ({ path }));
  for (const top of folders) {
    const prefix = `${top.name}/`;
    const files = await listedByGit(top.path, top.name, prefix);
    if (files !== undefined) {
      listed.push(...files);
    } else if (own === undefined) {
      for (const rest of await folderFiles(top.path, true)) listed.push({ path: `${prefix}${rest}` });
    }
  }
  const mentionedPaths = mentionedIn(folder, folders, mentioned);
  const found: FileCandidate[] = [];
  for (const file of listed) {
    const inside = file.repo?.inside;
    const match =
      matches(query, file.path, inside) ??
      (fuzzyQuery !== undefined && fuzzyMatches(fuzzyQuery, file.path) ? "fuzzy" : undefined);
    if (match === undefined) continue;
    // A tracked file deleted from the working tree is listed by git but cannot be opened.
    if (statSync(join(folder, file.path), { throwIfNoEntry: false })?.isFile() !== true) continue;
    found.push({
      path: file.path,
      ...(file.repo === undefined ? {} : { repo: file.repo.name }),
      match,
      mentioned: mentionedPaths.has(file.path) || (inside !== undefined && mentionedPaths.has(inside)),
    });
  }
  const depth = (path: string) => path.split("/").length;
  found.sort(
    (a, b) =>
      MATCH_ORDER[a.match] - MATCH_ORDER[b.match] ||
      Number(b.mentioned) - Number(a.mentioned) ||
      depth(a.path) - depth(b.path) ||
      (a.path < b.path ? -1 : a.path > b.path ? 1 : 0),
  );
  const unique = found.filter((candidate, at) => at === 0 || found[at - 1]?.path !== candidate.path);
  return { candidates: unique.slice(0, MAX_CANDIDATES), truncated: unique.length > MAX_CANDIDATES };
}
