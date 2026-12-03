/**
 * The git calls of the files feature, over the `git` executable in machine formats (no colors, pagers or path quoting
 * from the user's configuration): the top of the working tree holding a folder, a file's bytes at `HEAD` (DMN-089,
 * DMN-255) and the files a working tree lists (DMN-092). The environment's `GIT_DIR`-like variables are dropped, so a
 * daemon started from a git hook still asks about the folder it names.
 */

/** Variables that would point git at another repository than the folder's. */
const REPOSITORY_VARIABLES = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_COMMON_DIR"];

function gitEnv(): Record<string, string> {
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

/**
 * The bytes of `path` (relative to the directory `dir`, inside a working tree) at `HEAD`; `undefined` when `HEAD` does
 * not have it as a file, there is no `HEAD` yet, or git fails.
 */
export async function showHead(dir: string, path: string): Promise<Uint8Array<ArrayBuffer> | undefined> {
  // `./` makes the path relative to `dir` rather than to the top of the working tree.
  const id = await git(dir, ["rev-parse", "--verify", "--quiet", `HEAD:./${path}`]);
  if (id.code !== 0) return undefined;
  const object = line(id.stdout);
  const type = await git(dir, ["cat-file", "-t", object]);
  if (type.code !== 0 || line(type.stdout) !== "blob") return undefined;
  const blob = await git(dir, ["cat-file", "blob", object]);
  return blob.code === 0 ? blob.stdout : undefined;
}

/**
 * The files of the working tree at `dir`, relative to it: tracked ones and untracked ones not ignored, sorted, once
 * each; tracked files deleted from the working tree may be listed. `undefined` when git cannot list them.
 */
export async function listFiles(dir: string): Promise<string[] | undefined> {
  const output = await git(dir, ["ls-files", "--cached", "--others", "--exclude-standard", "-z"]).catch(
    () => undefined,
  );
  if (output?.code !== 0) return undefined;
  const files = new TextDecoder()
    .decode(output.stdout)
    .split("\0")
    // An untracked nested repository shows as its folder (`name/`).
    .filter((path) => path !== "" && !path.endsWith("/"));
  // A conflicted file is listed once per stage.
  return [...new Set(files)].sort();
}
