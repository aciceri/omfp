/**
 * The flavor's Git provider: working tree roots, live inventories and immutable blobs at HEAD (DMN-1470..DMN-1473),
 * plus the Git-only root listing for the changes widget (DMN-1476). Git environment overrides are removed so the
 * commands use the directory they name, even if omfp was started from a Git hook.
 */

import { realpath } from "node:fs/promises";
import { directories } from "../../daemon/src/features/files/trees.ts";
import type { Context, VcsProvider } from "../../daemon/src/workspace/api.ts";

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
async function toplevel(dir: string): Promise<string | undefined> {
  const output = await git(dir, ["rev-parse", "--show-toplevel"]).catch(() => undefined);
  return output?.code === 0 ? line(output.stdout) : undefined;
}

/** A file's blob at `HEAD`, by its object id, read from the working tree folder `dir`. */
interface HeadBlob {
  dir: string;
  id: string;
}

/**
 * The blob of `path` (relative to the directory `dir`, inside a working tree) at `HEAD`; `undefined` when `HEAD` does
 * not have it as a file, there is no `HEAD` yet, or git fails.
 */
async function headBlob(dir: string, path: string): Promise<HeadBlob | undefined> {
  // `./` makes the path relative to `dir` rather than to the top of the working tree.
  const id = await git(dir, ["rev-parse", "--verify", "--quiet", `HEAD:./${path}`]);
  if (id.code !== 0) return undefined;
  const object = line(id.stdout);
  const type = await git(dir, ["cat-file", "-t", object]);
  return type.code === 0 && line(type.stdout) === "blob" ? { dir, id: object } : undefined;
}

/** The bytes of `blob`, streamed from `git cat-file`; the stream errors when git fails. */
function blobStream(blob: HeadBlob): ReadableStream<Uint8Array> {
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
    async cancel() {
      child.kill();
      await reader.cancel();
    },
  });
}

/**
 * The files of the working tree at `dir`, relative to it, in git's order: tracked ones and untracked ones not ignored;
 * a conflicted file comes once per stage and tracked files deleted from the working tree may be listed (the caller
 * drops repeats and checks the files it keeps). `undefined` when git cannot list them.
 */
async function listFiles(dir: string): Promise<string[] | undefined> {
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

export const gitProvider: VcsProvider = {
  marker: ".git",
  root: toplevel,
  files: listFiles,
  async base(root, path) {
    const blob = await headBlob(root, path);
    return blob === undefined ? undefined : () => blobStream(blob);
  },
};

/** Discover the changes widget's Git roots at most six levels below the workspace. */
async function gitRoots(folder: string): Promise<string[]> {
  const paths: string[] = [];
  for await (const { path, dir, children } of directories(folder, { maxDepth: 6 })) {
    if (!children.some(({ name }) => name === ".git")) continue;
    const physical = await realpath(dir).catch(() => undefined);
    if (physical !== undefined && (await toplevel(physical)) === physical) paths.push(path);
  }
  return paths.sort((a, b) => Number(b === ".") - Number(a === ".") || a.localeCompare(b));
}

/** The flavor's Git part, in the user and workspace hosts. The changes method needs a workspace. */
export const gitPlugin = {
  name: "flavor-git",
  apply(ctx: Context) {
    ctx.vcs.define("git", gitProvider);
    ctx.plugin({
      name: "flavor-git-roots",
      inject: ["omfp"],
      apply(workspace: Context) {
        workspace.methods.define("git.roots", async () => ({ paths: await gitRoots(workspace.omfp.path) }));
      },
    });
  },
};
