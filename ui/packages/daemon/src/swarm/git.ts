/** DMN-1746. Each task owns its branch. Only a fresh, disposable checkout is used for testing the combined commit. */
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { decode } from "@omfp/core";
import { Commit, type Tested } from "@omfp/protocol";

import { ulid } from "../kernel/ids.ts";
import type { Integration } from "./publish.ts";
import { execute, gitProblem } from "./run-command.ts";

export interface Target {
  readonly branch: string;
  readonly destination: string;
  readonly check: readonly string[];
}

function object(text: string) {
  const id = decode.decodeOrUndefined(Commit, text);
  if (!id) throw gitProblem("object lookup", "expected a full commit ID");
  return id;
}
export async function remoteHead(cwd: string, { destination, branch }: Target, signal: AbortSignal) {
  const wanted = `refs/heads/${branch}`;
  const { exit, text } = await execute(
    cwd,
    signal,
    ["git", "ls-remote", "--refs", "--exit-code", "--", destination, wanted],
    "branch lookup",
    true,
  );
  if (exit !== 0) throw gitProblem("branch lookup", "exit", exit);
  const [hash, ref, ...extra] = text.split("\t");
  if (!hash || ref !== wanted || extra.length)
    throw gitProblem("branch lookup", "expected exactly the enrolled branch");
  return object(hash);
}
export class Git implements Integration {
  readonly #ref: string;
  readonly #target: Target;
  constructor(
    private readonly cwd: string,
    private readonly scratch: string,
    target: Target,
    private readonly signal: AbortSignal,
    readonly problem: Integration["problem"],
    private readonly authorize?: () => void,
  ) {
    this.#ref = `refs/heads/${target.branch}`;
    this.#target = Object.freeze({ ...target, check: Object.freeze([...target.check]) });
  }
  async #git(cwd: string, args: readonly [string, ...string[]], read = false, signal = this.signal) {
    const { exit, text } = await execute(cwd, signal, ["git", ...args], args[0], read);
    if (exit !== 0) throw gitProblem(args[0], "exit", exit);
    return text;
  }
  tip() {
    this.authorize?.();
    return remoteHead(this.cwd, this.#target, this.signal);
  }
  async fetch() {
    this.authorize?.();
    await this.#git(this.cwd, [
      "fetch",
      "--no-tags",
      "--no-write-fetch-head",
      "--",
      this.#target.destination,
      this.#ref,
    ]);
  }
  async checkout(thread: string, start: Commit, resume: boolean) {
    this.authorize?.();
    if (!/^[A-Z0-9]{26}$/.test(thread)) throw gitProblem("checkout", "expected a reserved thread ID");
    const dir = join(this.scratch, thread);
    const branch = `omfp/${thread}`;
    if (!resume) {
      mkdirSync(this.scratch, { recursive: true, mode: 0o700 });
      if (existsSync(dir)) throw gitProblem("checkout", "the reserved directory is already in use");
      await this.#git(this.cwd, ["worktree", "add", "--quiet", "-b", branch, "--", dir, start]);
    }
    const root = await this.#git(dir, ["rev-parse", "--show-toplevel"], true);
    const name = await this.#git(dir, ["symbolic-ref", "HEAD"], true);
    const common = async (path: string) =>
      realpathSync(await this.#git(path, ["rev-parse", "--path-format=absolute", "--git-common-dir"], true));
    if (
      realpathSync(root) !== realpathSync(dir) ||
      name !== `refs/heads/${branch}` ||
      (await common(dir)) !== (await common(this.cwd))
    )
      throw gitProblem("checkout", "the saved branch or repository changed");
    return dir;
  }
  async head(dir: string, from: Commit) {
    const head = object(await this.#git(dir, ["rev-parse", "--verify", "HEAD^{commit}"], true));
    await this.#git(dir, ["merge-base", "--is-ancestor", from, head]);
    if (await this.#git(dir, ["status", "--porcelain"], true))
      throw gitProblem("commit inspection", "uncommitted changes");
    return head;
  }
  async #temporary<T>(start: Commit, run: (dir: string) => Promise<T>) {
    mkdirSync(this.scratch, { recursive: true, mode: 0o700 });
    const dir = join(this.scratch, `check-${ulid()}`);
    await this.#git(this.cwd, ["worktree", "add", "--detach", "--quiet", "--", dir, start]);
    const attempt = await Promise.try(run, dir).then(
      (value) => ({ ok: true, value }) as const,
      (cause: unknown) => ({ ok: false, cause }) as const,
    );
    try {
      await this.#git(this.cwd, ["worktree", "remove", "--force", "--", dir], false, new AbortController().signal);
    } catch (error) {
      if (attempt.ok) throw error;
      this.problem("cleanup", error);
    }
    if (!attempt.ok) throw attempt.cause;
    return attempt.value;
  }
  async prepare(from: Commit, patches: readonly Commit[]) {
    await this.fetch();
    return this.#temporary(from, async (dir) => {
      for (const patch of patches) {
        const merge = await execute(
          dir,
          this.signal,
          ["git", "merge", "--no-edit", "--no-ff", "-m", `Merge reviewed change ${patch}`, "--", patch],
          "merge",
        );
        if (merge.exit === 1) return;
        if (merge.exit !== 0) throw gitProblem("merge", "exit", merge.exit);
      }
      const merged = await this.head(dir, from);
      for (const p of patches) await this.#git(dir, ["merge-base", "--is-ancestor", p, merged]);
      return merged === from ? undefined : merged;
    });
  }
  async check(commit: Commit) {
    return this.#temporary(commit, async (dir) => {
      this.authorize?.();
      const result = await execute(dir, this.signal, this.#target.check, "checks");
      if (result.exit !== 0) {
        this.problem("checks", gitProblem("checks", "exit", result.exit));
        return false;
      }
      return (await this.head(dir, commit)) === commit;
    });
  }
  async push({ from, commit }: Tested) {
    this.authorize?.();
    await this.#git(this.cwd, [
      "push",
      "--porcelain",
      "--no-follow-tags",
      "--recurse-submodules=no",
      `--force-with-lease=${this.#ref}:${from}`,
      "--",
      this.#target.destination,
      `${commit}:${this.#ref}`,
    ]);
  }
}
