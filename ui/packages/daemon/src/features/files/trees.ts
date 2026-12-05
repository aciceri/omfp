/** Directory and Git working-tree discovery for file search (DMN-1444) and changes (DMN-1446). */

import type { Dirent } from "node:fs";
import { readdir, realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import { toplevel } from "./git.ts";

/** Changes discovers trees at most this many directories below the workspace. */
export const GIT_ROOT_DEPTH = 6;

interface Directory {
  /** Workspace-relative path, `.` at its root. */
  path: string;
  dir: string;
  /** The physical Git root if this is a tree root or an entry point (workspace or link) inside a tree. */
  tree: string | undefined;
  /** Whether this directory itself is a working tree root. */
  isRoot: boolean;
  /** Whether this directory was entered through a workspace-level link. */
  linked: boolean;
  files: string[];
}

/**
 * Walk the visible directories parent first, including workspace-level directory links but not deeper links.
 * Check Git only at entry points and at `.git` markers (directories or worktree/submodule files), and never walk
 * Git's metadata. A broken or inaccessible entry does not hide its siblings.
 */
export async function* workspaceDirectories(folder: string, maxDepth = Infinity): AsyncGenerator<Directory> {
  const pending = [{ path: ".", depth: 0, linked: false }];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const { path, depth, linked } = next;
    const dir = join(folder, path);
    const entries: Dirent[] = await readdir(dir, { withFileTypes: true }).catch(() => []);
    const marked = entries.some(({ name }) => name === ".git");
    const entryPoint = depth === 0 || linked;
    const top = marked || entryPoint ? await toplevel(dir) : undefined;
    const physical = top !== undefined && marked ? await realpath(dir).catch(() => undefined) : undefined;
    const isRoot = physical !== undefined && top === physical;
    const files: string[] = [];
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
      } else {
        files.push(childPath);
      }
    }
    yield { path, dir, tree: isRoot || entryPoint ? top : undefined, isRoot, linked, files };
  }
}

/** The workspace-relative paths of working tree roots, ordered with the workspace itself first. */
export async function gitRoots(folder: string): Promise<string[]> {
  const paths: string[] = [];
  for await (const directory of workspaceDirectories(folder, GIT_ROOT_DEPTH)) {
    if (directory.isRoot) paths.push(directory.path);
  }
  return paths.sort((a, b) => Number(b === ".") - Number(a === ".") || a.localeCompare(b));
}
