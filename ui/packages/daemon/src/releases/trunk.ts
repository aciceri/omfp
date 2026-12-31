/**
 * Git for a trunk (D-43): what `omfp evolve` asks of a checkout before it makes a release (DMN-2134). git runs as a
 * program with separate arguments, never through a shell. It may only use transports that prove who answers or that
 * stay on this machine, it asks nobody for a password, and it is ended when it takes too long.
 */

import { shown, type Trunk } from "./installation.ts";
import { COMMIT } from "./store.ts";
import { skipped } from "./tree.ts";

/** How long the trunk gets to answer. */
export const NETWORK_MS = 120_000;
/** How long a question to a repository on this machine may take. */
const LOCAL_MS = 30_000;
/** What git may talk through: nothing that runs a command (`ext::`) and nothing that proves nothing of its peer. */
const PROTOCOLS = "https:ssh:file";
/** How much of git's own words a message repeats. */
const WORDS = 600;
/** How many files a finding names. */
const NAMED = 10;

interface Ran {
  readonly code: number;
  readonly out: string;
  readonly err: string;
}

/** Runs git with `args`; a git that is missing or too slow answers as a failed run, in words. */
export async function git(args: readonly string[], timeoutMs: number): Promise<Ran> {
  let run: ReturnType<typeof Bun.spawn<"ignore", "pipe", "pipe">>;
  try {
    run = Bun.spawn(["git", ...args], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: PROTOCOLS, LC_ALL: "C" },
    });
  } catch {
    return { code: 127, out: "", err: "git could not be started: it is not installed or not on PATH" };
  }
  let late = false;
  const timer = setTimeout(() => {
    late = true;
    run.kill("SIGKILL");
  }, timeoutMs);
  try {
    const [out, err, code] = await Promise.all([
      new Response(run.stdout).text(),
      new Response(run.stderr).text(),
      run.exited,
    ]);
    return late ? { code: 124, out, err: `git did not finish within ${timeoutMs / 1000} s` } : { code, out, err };
  } finally {
    clearTimeout(timer);
  }
}

/** git's words as a message may repeat them: short, and without a name or password an address held. */
export function words(err: string, trunk: Trunk): string {
  return err
    .replaceAll(trunk.url, shown(trunk.url))
    .replace(/([a-z]+:\/\/)[^/@\s]*@/g, "$1")
    .trim()
    .slice(0, WORDS);
}

/** What measuring a checkout against its trunk found (DMN-2134). */
export type Measured =
  /** Clean, and its commit is on the trunk. */
  | { readonly kind: "landed"; readonly commit: string }
  /** No git checkout whose commit holds the program. */
  | { readonly kind: "no-checkout" }
  /** Files a release would copy that no commit holds as they are; `more` of them are not named. */
  | { readonly kind: "edited"; readonly files: readonly string[]; readonly more: number }
  /** Clean, but its commit is not contained in the trunk's `head`. */
  | { readonly kind: "unlanded"; readonly commit: string; readonly head: string }
  /** The trunk did not say where it is, so nothing is known: `detail` is git's account. */
  | { readonly kind: "unreachable"; readonly detail: string };

/** The commit `checkout` stands on; `null` when it is no git checkout. */
export async function commitOf(checkout: string): Promise<string | null> {
  const { code, out } = await git(["-C", checkout, "rev-parse", "--verify", "--quiet", "HEAD^{commit}"], LOCAL_MS);
  const commit = out.trim();
  return code === 0 && COMMIT.test(commit) ? commit : null;
}

/**
 * The files under `ui` and `docs/brand` of `checkout` that a release would copy and that are not what the commit
 * holds: edited, new, or ignored by git. `omfp evolve` copies the folder, not the commit.
 */
async function edits(checkout: string): Promise<string[] | undefined> {
  const { code, out } = await git(
    [
      "-C",
      checkout,
      "status",
      "--porcelain",
      "-z",
      "--untracked-files=all",
      "--ignored=matching",
      "--",
      "ui",
      "docs/brand",
    ],
    LOCAL_MS,
  );
  if (code !== 0) return undefined;
  const files: string[] = [];
  const entries = out.split("\0");
  for (let at = 0; at < entries.length; at += 1) {
    const entry = entries[at] ?? "";
    if (entry.length < 4) continue;
    const state = entry.slice(0, 2);
    const path = entry.slice(3);
    // A rename or a copy names where it came from in an entry of its own.
    if (state.includes("R") || state.includes("C")) at += 1;
    if (path.split("/").some((part) => part !== "" && skipped(part))) continue;
    files.push(`${state} ${path}`);
  }
  return files;
}

/** Measures `checkout` against `trunk`: whether a release made of it would be one of the trunk (DMN-2134). */
export async function measure(checkout: string, trunk: Trunk, timeoutMs = NETWORK_MS): Promise<Measured> {
  const commit = await commitOf(checkout);
  // A folder inside another project's checkout has a commit too, and that commit does not hold the program.
  const tracked = await git(["-C", checkout, "ls-files", "--error-unmatch", "--", "ui/package.json"], LOCAL_MS);
  if (commit === null || tracked.code !== 0) return { kind: "no-checkout" };

  const edited = await edits(checkout);
  if (edited === undefined) return { kind: "no-checkout" };
  if (edited.length > 0) {
    return { kind: "edited", files: edited.slice(0, NAMED), more: Math.max(0, edited.length - NAMED) };
  }

  const ref = `refs/heads/${trunk.ref}`;
  const asked = await git(["-C", checkout, "ls-remote", "--end-of-options", trunk.url, ref], timeoutMs);
  const head = asked.out.split("\n")[0]?.split("\t")[0] ?? "";
  if (asked.code !== 0) return { kind: "unreachable", detail: words(asked.err, trunk) };
  if (!COMMIT.test(head)) return { kind: "unreachable", detail: `It has no branch ${trunk.ref}.` };
  if (head === commit) return { kind: "landed", commit };

  // The trunk's history is needed to compare; a checkout that never saw this head fetches it.
  const known = await git(["-C", checkout, "cat-file", "-e", `${head}^{commit}`], LOCAL_MS);
  if (known.code !== 0) {
    const fetched = await git(
      ["-C", checkout, "fetch", "--quiet", "--no-tags", "--end-of-options", trunk.url, ref],
      timeoutMs,
    );
    if (fetched.code !== 0) return { kind: "unreachable", detail: words(fetched.err, trunk) };
  }
  const contained = await git(["-C", checkout, "merge-base", "--is-ancestor", commit, head], LOCAL_MS);
  if (contained.code === 0) return { kind: "landed", commit };
  if (contained.code === 1) return { kind: "unlanded", commit, head };
  return { kind: "unreachable", detail: words(contained.err, trunk) };
}
