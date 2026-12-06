/** Visible directory walking and provider inventory scopes for file search (DMN-1472). */

import type { Dirent } from "node:fs";
import { readdir, realpath, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { claim, pathIn, type VcsProvider, type VcsRoot } from "../../workspace/vcs.ts";

interface Directory {
  /** Workspace-relative path, `.` at its root. */
  path: string;
  dir: string;
  depth: number;
  /** Whether this directory was entered through a workspace-level link. */
  linked: boolean;
  children: Dirent[];
}

interface WalkOptions {
  maxDepth?: number;
  skip?: ReadonlySet<string>;
}

/** Walk visible directories parent first, following directory links only at the workspace's top level. */
export async function* directories(
  folder: string,
  { maxDepth = Infinity, skip }: WalkOptions = {},
): AsyncGenerator<Directory> {
  const pending = [{ path: ".", depth: 0, linked: false }];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const { path, depth, linked } = next;
    if (skip?.has(path)) continue;
    const dir = join(folder, path);
    const children = await readdir(dir, { withFileTypes: true }).catch(() => []);
    if (depth < maxDepth) {
      for (const entry of children) {
        if (entry.name.startsWith(".")) continue;
        const childPath = join(path, entry.name);
        if (entry.isDirectory()) {
          pending.push({ path: childPath, depth: depth + 1, linked: false });
        } else if (
          depth === 0 &&
          entry.isSymbolicLink() &&
          (await stat(join(dir, entry.name)).catch(() => undefined))?.isDirectory()
        ) {
          pending.push({ path: childPath, depth: 1, linked: true });
        }
      }
    }
    yield { path, dir, depth, linked, children };
  }
}

interface TreeEntry extends VcsRoot {
  /** Workspace-relative path where this scope starts. */
  path: string;
  /** The scope's path inside the tree (empty at the root). */
  fromRoot: string;
}

interface WorkspaceTrees {
  readonly entries: readonly TreeEntry[];
  /** Ordinary directories a provider declines even though it claimed their parent. */
  readonly plainScopes: readonly string[];
  readonly links: readonly { name: string; path: string }[];
}

/** Discover provider scopes, retaining distinct entry points even when they link to the same tree. */
async function discover(folder: string, providers: readonly VcsProvider[]): Promise<WorkspaceTrees> {
  const entries: TreeEntry[] = [];
  const plainScopes: string[] = [];
  const links: { name: string; path: string }[] = [];
  const owners = new Map<string, VcsRoot>();
  for await (const { path, dir, depth, linked, children } of directories(folder)) {
    if (linked) links.push({ name: path, path: dir });
    const entryPoint = depth === 0 || linked;
    const parentOwner = depth === 0 ? undefined : owners.get(dirname(path));
    const inherited = entryPoint ? undefined : parentOwner;
    const inheritedIndex = inherited === undefined ? providers.length : providers.indexOf(inherited.provider);
    let held: VcsRoot | undefined;
    let physical: string | undefined;
    for (const [index, provider] of providers.entries()) {
      if (!entryPoint && provider.marker !== undefined && !children.some(({ name }) => name === provider.marker)) {
        // If a higher-priority provider won the parent, this provider was not tried and we cannot inherit its result.
        if (index < inheritedIndex) continue;
        if (index === inheritedIndex) {
          held = inherited;
          break;
        }
      }
      physical ??= await realpath(dir).catch(() => undefined);
      if (physical === undefined) break;
      held = await claim(provider, physical);
      if (held !== undefined) break;
    }
    if (held === undefined) {
      if (parentOwner !== undefined) plainScopes.push(path);
      continue;
    }
    owners.set(path, held);
    if (inherited !== undefined && held.provider === inherited.provider && held.root === inherited.root) continue;
    physical ??= await realpath(dir).catch(() => undefined);
    const fromRoot = physical === undefined ? undefined : pathIn(held.root, physical);
    if (fromRoot !== undefined) entries.push({ ...held, path, fromRoot });
  }
  return { entries, links, plainScopes };
}

/** Plain files are read live. Prune claimed subtrees when they have no unclaimed directories inside. */
export async function* plainFileBatches(
  folder: string,
  skip: ReadonlySet<string>,
  include?: (directory: string) => boolean,
): AsyncGenerator<string[]> {
  for await (const { path, children } of directories(folder, { skip })) {
    if (include?.(path) === false) continue;
    const files = children
      .filter((entry) => !entry.name.startsWith(".") && !entry.isDirectory())
      .map(({ name }) => join(path, name));
    if (files.length > 0) yield files;
  }
}

/** File picker keystrokes share discovery, not the current provider inventories. */
export const TREE_CACHE_MS = 5_000;
const MAX_CACHED_WORKSPACES = 16;

interface CachedTrees {
  expires: number;
  layout: Promise<WorkspaceTrees>;
  providers: readonly VcsProvider[];
}

export class WorkspaceTreeCache {
  readonly #cache = new Map<string, CachedTrees>();

  constructor(
    private readonly providers: () => readonly VcsProvider[] = () => [],
    private readonly now: () => number = Date.now,
  ) {}

  get(folder: string): Promise<WorkspaceTrees> {
    const providers = this.providers();
    const cached = this.#cache.get(folder);
    if (cached !== undefined) {
      this.#cache.delete(folder);
      if (
        this.now() < cached.expires &&
        providers.length === cached.providers.length &&
        providers.every((provider, i) => provider === cached.providers[i])
      ) {
        this.#cache.set(folder, cached);
        return cached.layout;
      }
    }
    if (this.#cache.size >= MAX_CACHED_WORKSPACES) {
      const oldest = this.#cache.keys().next().value;
      if (oldest !== undefined) this.#cache.delete(oldest);
    }
    // In-flight scans are shared too. The reuse window begins once the scan completes.
    const entry = { expires: Infinity, layout: discover(folder, providers), providers };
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
