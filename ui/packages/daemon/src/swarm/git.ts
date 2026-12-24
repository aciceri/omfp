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
  return remoteRef(cwd, destination, `refs/heads/${branch}`, signal);
}
async function remoteRef(cwd: string, destination: string, wanted: string, signal: AbortSignal) {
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
/** A worker may manage an assigned checkout without receiving the integration target (DMN-1759). */
export class Worktrees {
  constructor(
    protected readonly cwd: string,
    protected readonly scratch: string,
    protected readonly signal: AbortSignal,
    protected readonly authorize?: () => void,
  ) {}
  protected async git(cwd: string, args: readonly [string, ...string[]], read = false, signal = this.signal) {
    const config = args[0] === "fetch" ? ["-c", "fetch.fsckObjects=true"] : [];
    const { exit, text } = await execute(cwd, signal, ["git", ...config, ...args], args[0], read);
    if (exit !== 0) throw gitProblem(args[0], "exit", exit);
    return text;
  }
  async checkout(thread: string, start: Commit, resume: boolean) {
    this.authorize?.();
    if (!/^[A-Z0-9]{26}$/.test(thread)) throw gitProblem("checkout", "expected a reserved thread ID");
    const dir = join(this.scratch, thread);
    const branch = `omfp/${thread}`;
    if (!resume) {
      mkdirSync(this.scratch, { recursive: true, mode: 0o700 });
      if (existsSync(dir)) throw gitProblem("checkout", "the reserved directory is already in use");
      await this.git(this.cwd, ["worktree", "add", "--quiet", "-b", branch, "--", dir, start]);
    }
    const root = await this.git(dir, ["rev-parse", "--show-toplevel"], true);
    const name = await this.git(dir, ["symbolic-ref", "HEAD"], true);
    const common = async (path: string) =>
      realpathSync(await this.git(path, ["rev-parse", "--path-format=absolute", "--git-common-dir"], true));
    if (
      realpathSync(root) !== realpathSync(dir) ||
      name !== `refs/heads/${branch}` ||
      (await common(dir)) !== (await common(this.cwd))
    )
      throw gitProblem("checkout", "the saved branch or repository changed");
    return dir;
  }
  async head(dir: string, from: Commit, inputs: readonly Commit[] = []) {
    const head = object(await this.git(dir, ["rev-parse", "--verify", "HEAD^{commit}"], true));
    for (const commit of new Set([from, ...inputs])) await this.git(dir, ["merge-base", "--is-ancestor", commit, head]);
    if (await this.git(dir, ["status", "--porcelain"], true))
      throw gitProblem("commit inspection", "uncommitted changes");
    return head;
  }

  protected async update(destination: string, ref: string, commit: Commit, expected: Commit | "") {
    this.authorize?.();
    await this.git(this.cwd, [
      "push",
      "--porcelain",
      "--no-follow-tags",
      "--recurse-submodules=no",
      `--force-with-lease=${ref}:${expected}`,
      "--",
      destination,
      `${commit}:${ref}`,
    ]);
  }
}

export class Git extends Worktrees implements Integration {
  readonly #ref: string;
  readonly #target: Target;
  constructor(
    cwd: string,
    scratch: string,
    target: Target,
    signal: AbortSignal,
    readonly problem: Integration["problem"],
    authorize?: () => void,
  ) {
    super(cwd, scratch, signal, authorize);
    this.#ref = `refs/heads/${target.branch}`;
    this.#target = Object.freeze({ ...target, check: Object.freeze([...target.check]) });
  }
  tip() {
    this.authorize?.();
    return remoteHead(this.cwd, this.#target, this.signal);
  }
  async fetch() {
    this.authorize?.();
    await this.git(this.cwd, [
      "fetch",
      "--no-tags",
      "--no-write-fetch-head",
      "--",
      this.#target.destination,
      this.#ref,
    ]);
  }
  async #temporary<T>(start: Commit, run: (dir: string) => Promise<T>) {
    mkdirSync(this.scratch, { recursive: true, mode: 0o700 });
    const dir = join(this.scratch, `check-${ulid()}`);
    await this.git(this.cwd, ["worktree", "add", "--detach", "--quiet", "--", dir, start]);
    const attempt = await Promise.try(run, dir).then(
      (value) => ({ ok: true, value }) as const,
      (cause: unknown) => ({ ok: false, cause }) as const,
    );
    try {
      await this.git(this.cwd, ["worktree", "remove", "--force", "--", dir], false, new AbortController().signal);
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
        if (merge.exit === 1) {
          const unmerged = await execute(
            dir,
            this.signal,
            ["git", "diff", "--quiet", "--diff-filter=U"],
            "inspect conflict",
          );
          if (unmerged.exit === 1) return;
        }
        if (merge.exit !== 0) throw gitProblem("merge", "exit", merge.exit);
      }
      return this.head(dir, from, patches);
    });
  }
  async check(commit: Commit) {
    return this.#temporary(commit, async (dir) => {
      this.authorize?.();
      const result = await execute(dir, this.signal, this.#target.check, "checks");
      if ((await this.head(dir, commit)) !== commit) throw gitProblem("checks", "checked commit changed");
      if (result.exit !== 0) {
        this.problem("checks", gitProblem("checks", "exit", result.exit));
        return false;
      }
      return true;
    });
  }
  push({ from, commit }: Tested) {
    return this.update(this.#target.destination, this.#ref, commit, from);
  }
}

/** Each operator names a private staging repository. The peer can only name a commit.
 * Repeating an upload can only confirm the same object. No staging ref is a target branch. */
export class Staging extends Worktrees {
  constructor(
    cwd: string,
    scratch: string,
    signal: AbortSignal,
    authorize: () => void,
    private readonly destination: string,
  ) {
    super(cwd, scratch, signal, authorize);
  }
  async #verify(base: Commit, commit: Commit) {
    const id = object(await this.git(this.cwd, ["rev-parse", "--verify", `${commit}^{commit}`], true));
    if (id !== commit) throw gitProblem("staging", "the exchange did not name the assigned commit");
    await this.git(this.cwd, ["merge-base", "--is-ancestor", base, commit]);
  }
  async share(base: Commit, commit: Commit) {
    this.authorize?.();
    await this.#verify(base, commit);
    await this.update(this.destination, `refs/omfp/exchange/${commit}`, commit, "");
  }
  async receive(base: Commit, commit: Commit) {
    const ref = `refs/omfp/exchange/${commit}`;
    this.authorize?.();
    if ((await remoteRef(this.cwd, this.destination, ref, this.signal)) !== commit)
      throw gitProblem("staging", "the shared ref changed before transfer");
    this.authorize?.();
    await this.git(this.cwd, [
      "fetch",
      "--no-tags",
      "--no-write-fetch-head",
      "--no-recurse-submodules",
      "--",
      this.destination,
      ref,
    ]);
    await this.#verify(base, commit);
    this.authorize?.();
    // Pin only the checked object for restart and garbage collection, independent of later ref changes.
    await this.git(this.cwd, ["update-ref", "--no-deref", ref, commit]);
  }
}
