/** Directory and Git working-tree discovery for file search (DMN-1444) and changes (DMN-1446). */

import type { Dirent } from "node:fs";
import { readdir, realpath, stat } from "node:fs/promises";
import { join, relative } from "node:path";
import { toplevel } from "./git.ts";

/** Changes discovers trees at most this many directories below the workspace. */
const GIT_ROOT_DEPTH = 6;

interface Directory {
  /** Workspace-relative path, `.` at its root. */
  path: string;
  dir: string;
  depth: number;
  /** Whether this directory was entered through a workspace-level link. */
  linked: boolean;
  marked: boolean;
  files: string[];
}

interface WalkOptions {
  maxDepth?: number;
  skip?: ReadonlySet<string>;
  listFiles?: boolean;
}

/**
 * Walk the visible directories parent first, including workspace-level directory links but not deeper links.
 * Do not enter paths in `skip` or Git's metadata. A broken or inaccessible entry does not hide its siblings.
 */
async function* directories(
  folder: string,
  { maxDepth = Infinity, skip, listFiles = false }: WalkOptions = {},
): AsyncGenerator<Directory> {
  const pending = [{ path: ".", depth: 0, linked: false }];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const { path, depth, linked } = next;
    if (skip?.has(path)) continue;
    const dir = join(folder, path);
    const entries: Dirent[] = await readdir(dir, { withFileTypes: true }).catch(() => []);
    const marked = entries.some(({ name }) => name === ".git");
    const files: string[] = [];
    if (depth < maxDepth || listFiles) {
      for (const entry of entries) {
        if (entry.name.startsWith(".")) continue;
        const childPath = path === "." ? entry.name : `${path}/${entry.name}`;
        if (entry.isDirectory()) {
          if (depth < maxDepth) pending.push({ path: childPath, depth: depth + 1, linked: false });
        } else if (
          depth === 0 &&
          maxDepth > 0 &&
          entry.isSymbolicLink() &&
          (await stat(join(dir, entry.name)).catch(() => undefined))?.isDirectory()
        ) {
          pending.push({ path: childPath, depth: 1, linked: true });
        } else if (listFiles) {
          files.push(childPath);
        }
      }
    }
    yield { path, dir, depth, linked, marked, files };
  }
}

interface GitEntry {
  path: string;
  dir: string;
  /** The physical Git working tree root. */
  tree: string;
  /** The entry's path inside the tree (empty at the root). */
  fromRoot: string;
  /** Whether this directory is the root, rather than a workspace or link inside a tree. */
  isRoot: boolean;
}

interface WorkspaceTrees {
  readonly entries: readonly GitEntry[];
  readonly links: readonly { name: string; path: string }[];
}

/** Check Git only at workspace entry points and `.git` markers (directories or worktree/submodule files). */
async function discover(folder: string, maxDepth = Infinity): Promise<WorkspaceTrees> {
  const entries: GitEntry[] = [];
  const links: { name: string; path: string }[] = [];
  for await (const { path, dir, depth, linked, marked } of directories(folder, { maxDepth })) {
    if (linked) links.push({ name: path, path: dir });
    const entryPoint = depth === 0 || linked;
    if (!marked && !entryPoint) continue;
    const tree = await toplevel(dir);
    if (tree === undefined) continue;
    const physical = await realpath(dir).catch(() => undefined);
    if (physical === undefined) continue;
    const isRoot = marked && tree === physical;
    if (isRoot || entryPoint) entries.push({ path, dir, tree, isRoot, fromRoot: relative(tree, physical) });
  }
  return { entries, links };
}

/** Plain files are read live, without descending into directories supplied by Git. */
export async function* plainFileBatches(folder: string, skip: ReadonlySet<string>): AsyncGenerator<string[]> {
  for await (const { files } of directories(folder, { skip, listFiles: true })) {
    if (files.length > 0) yield files;
  }
}

/** File picker keystrokes share discovery, not Git's file inventory. */
export const TREE_CACHE_MS = 5_000;
const MAX_CACHED_WORKSPACES = 16;

interface CachedTrees {
  expires: number;
  layout: Promise<WorkspaceTrees>;
}

export class WorkspaceTreeCache {
  readonly #cache = new Map<string, CachedTrees>();

  constructor(private readonly now: () => number = Date.now) {}

  get(folder: string): Promise<WorkspaceTrees> {
    const cached = this.#cache.get(folder);
    if (cached !== undefined) {
      this.#cache.delete(folder);
      if (this.now() < cached.expires) {
        this.#cache.set(folder, cached);
        return cached.layout;
      }
    }
    if (this.#cache.size >= MAX_CACHED_WORKSPACES) {
      const oldest = this.#cache.keys().next().value;
      if (oldest !== undefined) this.#cache.delete(oldest);
    }
    // In-flight scans are shared too. The reuse window begins once the scan completes.
    const entry = { expires: Infinity, layout: discover(folder) };
    this.#cache.set(folder, entry);
    entry.layout.then(
      () => {
        entry.expires = this.now() + TREE_CACHE_MS;
      },
      () => {
        if (this.#cache.get(folder) === entry) this.#cache.delete(folder);
      },
    );
    return entry.layout;
  }
}

/** A fresh discovery for the changes view, with the workspace itself first. */
export async function gitRoots(folder: string): Promise<string[]> {
  const { entries } = await discover(folder, GIT_ROOT_DEPTH);
  return entries
    .filter(({ isRoot }) => isRoot)
    .map(({ path }) => path)
    .sort((a, b) => Number(b === ".") - Number(a === ".") || a.localeCompare(b));
}
