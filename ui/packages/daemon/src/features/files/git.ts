/**
 * The git calls of the files feature, over the `git` executable in machine formats (no colors, pagers or path quoting
 * from the user's configuration): the top of the working tree holding a folder, a file's blob at `HEAD` (DMN-1443,
 * DMN-255), read as a stream (a blob may be any size: hashed and kept only up to a cap, never held whole), and the
 * files a working tree lists (DMN-1444). The environment's `GIT_DIR`-like variables are dropped, so a daemon started
 * from a git hook still asks about the folder it names.
 */

import { createHash } from "node:crypto";

/** Variables that would point git at another repository than the folder's. */
const REPOSITORY_VARIABLES = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_COMMON_DIR"];

/** The environment for Git reads of a path without repository overrides. */
export function gitEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !REPOSITORY_VARIABLES.includes(key)) env[key] = value;
  }
  return env;
}

interface Output {
  code: number;
  stdout: Uint8Array<ArrayBuffer>;
}

async function git(dir: string, args: string[]): Promise<Output> {
  const child = Bun.spawn(["git", "-c", "core.quotePath=false", ...args], {
    cwd: dir,
    env: gitEnv(),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  });
  const [stdout, code] = await Promise.all([new Response(child.stdout).bytes(), child.exited]);
  return { code, stdout };
}

function line(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes).replace(/\n$/, "");
}

/** The top of the git working tree holding the directory `dir`; `undefined` outside every one or when git fails. */
export async function toplevel(dir: string): Promise<string | undefined> {
  const output = await git(dir, ["rev-parse", "--show-toplevel"]).catch(() => undefined);
  return output?.code === 0 ? line(output.stdout) : undefined;
}

/** A file's blob at `HEAD`, by its object id, read from the working tree folder `dir`. */
export interface HeadBlob {
  dir: string;
  id: string;
}

/**
 * The blob of `path` (relative to the directory `dir`, inside a working tree) at `HEAD`; `undefined` when `HEAD` does
 * not have it as a file, there is no `HEAD` yet, or git fails.
 */
export async function headBlob(dir: string, path: string): Promise<HeadBlob | undefined> {
  // `./` makes the path relative to `dir` rather than to the top of the working tree.
  const id = await git(dir, ["rev-parse", "--verify", "--quiet", `HEAD:./${path}`]);
  if (id.code !== 0) return undefined;
  const object = line(id.stdout);
  const type = await git(dir, ["cat-file", "-t", object]);
  return type.code === 0 && line(type.stdout) === "blob" ? { dir, id: object } : undefined;
}

/** The bytes of `blob`, streamed from `git cat-file`; the stream errors when git fails. */
export function blobStream(blob: HeadBlob): ReadableStream<Uint8Array> {
  const child = Bun.spawn(["git", "cat-file", "blob", blob.id], {
    cwd: blob.dir,
    env: gitEnv(),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  });
  const reader = child.stdout.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await reader.read();
      if (!done) {
        controller.enqueue(value);
        return;
      }
      if ((await child.exited) === 0) controller.close();
      else controller.error(new Error(`git cat-file blob ${blob.id} failed`));
    },
    cancel() {
      child.kill();
    },
  });
}

/** What one pass over a blob found: its size, the hex SHA-1 of its bytes and its first `keep` bytes. */
export interface ScannedBlob {
  size: number;
  hash: string;
  start: Uint8Array;
}

/** Reads `blob` once, hashing it and keeping only its first `keep` bytes; `undefined` when git fails. */
export async function scanBlob(blob: HeadBlob, keep: number): Promise<ScannedBlob | undefined> {
  const hasher = createHash("sha1");
  const kept: Uint8Array[] = [];
  let keptSize = 0;
  let size = 0;
  try {
    for await (const chunk of blobStream(blob)) {
      hasher.update(chunk);
      size += chunk.length;
      if (keptSize < keep) {
        const part = chunk.subarray(0, keep - keptSize);
        kept.push(part);
        keptSize += part.length;
      }
    }
  } catch {
    return undefined;
  }
  return { size, hash: hasher.digest("hex"), start: Buffer.concat(kept) };
}

/**
 * The files of the working tree at `dir`, relative to it, in git's order: tracked ones and untracked ones not ignored;
 * a conflicted file comes once per stage and tracked files deleted from the working tree may be listed (the caller
 * drops repeats and checks the files it keeps). `undefined` when git cannot list them.
 */
export async function listFiles(dir: string): Promise<string[] | undefined> {
  const output = await git(dir, ["ls-files", "--cached", "--others", "--exclude-standard", "-z"]).catch(
    () => undefined,
  );
  if (output?.code !== 0) return undefined;
  return (
    new TextDecoder()
      .decode(output.stdout)
      .split("\0")
      // An untracked nested repository shows as its folder (`name/`).
      .filter((path) => path !== "" && !path.endsWith("/"))
  );
}
