/**
 * Provider contract and shared file-side helpers for ctx.vcs (DMN-1470, DMN-1471, DMN-1473, DMN-1475).
 * The provider's functions and base streams stay in the host, never in the kernel.
 */

import { createHash } from "node:crypto";
import { lstat, realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

type MaybePromise<T> = T | Promise<T>;

/** Opens a fresh stream of the same snapshot bytes each time (e.g. read an immutable object ID, not a moving ref). */
export type VcsBlob = () => ReadableStream<Uint8Array>;

/** A version control provider registered with ctx.vcs.define. Paths use the host's filesystem. */
export interface VcsProvider {
  /** The absolute, physical tree root containing this existing physical directory; undefined if not claimed. */
  root(dir: string): MaybePromise<string | undefined>;
  /** Current tracked and non-ignored untracked file paths relative to root, with '/' separators. */
  files(root: string): MaybePromise<readonly string[] | undefined>;
  /** The immutable base blob for a root-relative path, even if the working file is gone. */
  base(root: string, path: string): MaybePromise<VcsBlob | undefined>;
  /**
   * Optional discovery optimization: if no child entry named marker exists, an ordinary subdirectory inherits this
   * provider's claim (or lack thereof) from its parent. Workspace and linked directory entry points are always probed.
   */
  marker?: string;
}

export interface VcsRoot {
  provider: VcsProvider;
  root: string;
}

export interface BaseData {
  size: number;
  hash: string;
  start: Uint8Array;
}

export interface BaseFile {
  root: string;
  data?: BaseData;
  blob?: VcsBlob;
}

/** Calls a provider without making a failing backend prevent access to the working copy. */
export async function tryVcs<T>(run: () => MaybePromise<T>): Promise<T | undefined> {
  try {
    return await run();
  } catch {
    return undefined;
  }
}

/** A path below root, or "" for the root itself; no result for a path beyond it. */
export function pathIn(root: string, path: string): string | undefined {
  const local = relative(root, path);
  return local === ".." || local.startsWith("../") || isAbsolute(local) ? undefined : local;
}

/** Resolve one provider's claim for a physical directory. */
export async function claim(provider: VcsProvider, dir: string): Promise<VcsRoot | undefined> {
  const root = await tryVcs(() => provider.root(dir));
  if (typeof root !== "string" || !isAbsolute(root) || pathIn(root, dir) === undefined) return undefined;
  return { provider, root: resolve(root) };
}

async function firstClaim(providers: readonly VcsProvider[], dir: string): Promise<VcsRoot | undefined> {
  for (const provider of providers) {
    const held = await claim(provider, dir);
    if (held !== undefined) return held;
  }
  return undefined;
}

/** True for a directory which is itself the first claiming provider's root. */
export async function marksRoot(providers: readonly VcsProvider[], dir: string): Promise<boolean> {
  if (providers.length === 0) return false;
  const physical = await realpath(dir).catch(() => undefined);
  if (physical === undefined) return false;
  const marker = providers.length === 1 ? providers[0]?.marker : undefined;
  if (marker !== undefined && (await lstat(join(physical, marker)).catch(() => undefined)) === undefined) {
    return false;
  }
  return (await firstClaim(providers, physical))?.root === physical;
}

/** Hash the whole blob without retaining more than its first keep bytes. */
async function scanBlob(blob: VcsBlob, keep: number): Promise<BaseData> {
  const hasher = createHash("sha1");
  const kept: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of blob()) {
    hasher.update(chunk);
    if (size < keep) kept.push(Uint8Array.from(chunk.subarray(0, keep - size)));
    size += chunk.length;
  }
  return { size, hash: hasher.digest("hex"), start: Buffer.concat(kept) };
}

/** The path's root name, and (if keep supplied) the base side of a file. Descend from the nearest existing parent. */
export async function baseFile(
  providers: readonly VcsProvider[],
  full: string,
  keep: number | undefined,
): Promise<BaseFile | undefined> {
  if (providers.length === 0) return undefined;
  let dir = dirname(full);
  while (!(await stat(dir).catch(() => undefined))?.isDirectory()) {
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
  const physical = await realpath(dir).catch(() => undefined);
  if (physical === undefined) return undefined;
  const held = await firstClaim(providers, physical);
  if (held === undefined) return undefined;
  const root = basename(held.root);
  if (keep === undefined) return { root };
  const path = pathIn(held.root, join(physical, relative(dir, full)));
  if (path === undefined) return { root };
  const blob = await tryVcs(() => held.provider.base(held.root, path));
  if (blob === undefined) return { root };
  const data = await tryVcs(() => scanBlob(blob, keep));
  return data === undefined ? { root } : { root, data, blob };
}
