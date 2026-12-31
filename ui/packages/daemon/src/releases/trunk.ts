/**
 * Git for a trunk (D-43): what `omfp evolve` asks of a checkout before it makes a release (DMN-2134), and the
 * daemon's own repository of its trunk's head (DMN-2137). git runs as a program with separate arguments, never through
 * a shell. It may only use transports that prove who answers or that stay on this machine, it asks nobody for a
 * password, and nobody waits for it longer than its time.
 */

import { existsSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { shown, type Trunk } from "./installation.ts";
import { COMMIT, releasesDir } from "./store.ts";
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

/**
 * Runs git with `args`; a git that is missing or too slow answers as a failed run, in words. After `timeoutMs` git is
 * ended and nobody waits for what it or a helper of its might still write.
 */
export async function git(
  args: readonly string[],
  timeoutMs: number,
  env: Readonly<Record<string, string>> = {},
): Promise<Ran> {
  let run: ReturnType<typeof Bun.spawn<"ignore", "pipe", "pipe">>;
  try {
    run = Bun.spawn(["git", ...args], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: PROTOCOLS, LC_ALL: "C", ...env },
    });
  } catch {
    return { code: 127, out: "", err: "git could not be started: it is not installed or not on PATH" };
  }
  let timer: Timer | undefined;
  const late = new Promise<"late">((resolve) => {
    timer = setTimeout(resolve, timeoutMs, "late");
  });
  const done = Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
  try {
    const ended = await Promise.race([done, late]);
    if (ended === "late") {
      run.kill("SIGKILL");
      // What it wrote so far is nobody's to wait for.
      done.catch(() => undefined);
      return { code: 124, out: "", err: `git did not finish within ${timeoutMs / 1000} s` };
    }
    const [out, err, code] = ended;
    return { code, out, err };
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

/** What the daemon's own repository of its trunk says of the trunk's head. */
export type Head =
  | { readonly kind: "head"; readonly commit: string }
  /** The trunk could not be read just now: it may answer later. `detail` is git's account. */
  | { readonly kind: "unreachable"; readonly detail: string };

/** A trunk as its follower needs it (DMN-2137): where its head is, and the program of a commit. */
export interface TrunkRepository {
  /** Fetches the trunk's head and answers its commit. */
  head(): Promise<Head>;
  /** Writes `ui` and `docs/brand` of `commit` into `folder`; throws with git's account when it cannot. */
  checkout(commit: string, folder: string): Promise<void>;
  /** The first line of the commit's message. */
  subject(commit: string): Promise<string>;
}

/** An unattended ssh must fail where a person would be asked, unless the user's own command says otherwise. */
const UNATTENDED = { GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND ?? "ssh -o BatchMode=yes" };
const SUBJECT = 120;

/**
 * The trunk through a bare repository of the daemon's own, `<data>/releases/trunk.git`, which holds the head's commit
 * and nothing of its history. A checkout never touches a working tree of the user's.
 */
export function gitTrunk(dataDir: string, trunk: Trunk, timeoutMs = NETWORK_MS): TrunkRepository {
  const dir = join(releasesDir(dataDir), "trunk.git");
  const repository = ["--git-dir", dir];
  const kept = "refs/heads/trunk";
  const unreachable = (ran: Ran): Head => ({
    kind: "unreachable",
    detail: words(ran.err, trunk) || `git ended with status ${ran.code}.`,
  });
  return {
    async head() {
      if (!existsSync(join(dir, "HEAD"))) {
        await mkdir(releasesDir(dataDir), { recursive: true, mode: 0o700 });
        const made = await git(["init", "--quiet", "--bare", dir], LOCAL_MS);
        if (made.code !== 0) return unreachable(made);
      }
      const fetched = await git(
        [
          ...repository,
          ...["fetch", "--quiet", "--no-tags", "--depth", "1", "--end-of-options"],
          ...[trunk.url, `+refs/heads/${trunk.ref}:${kept}`],
        ],
        timeoutMs,
        UNATTENDED,
      );
      if (fetched.code !== 0) return unreachable(fetched);
      const said = await git([...repository, "rev-parse", "--verify", "--quiet", `${kept}^{commit}`], LOCAL_MS);
      const commit = said.out.trim();
      return said.code === 0 && COMMIT.test(commit) ? { kind: "head", commit } : unreachable(said);
    },
    async checkout(commit, folder) {
      // An index of its own: the repository has no working tree, and two checkouts never share one.
      const index = `${folder}.index`;
      try {
        await mkdir(folder, { recursive: true });
        const out = await git(
          ["--git-dir", dir, "--work-tree", folder, "checkout", "--quiet", commit, "--", "ui", "docs/brand"],
          NETWORK_MS,
          { GIT_INDEX_FILE: index },
        );
        if (out.code !== 0) {
          throw new Error(
            `The program of ${commit.slice(0, 8)} could not be taken out of the trunk's repository: ${words(out.err, trunk) || `git ended with status ${out.code}`}`,
          );
        }
      } finally {
        await rm(index, { force: true });
      }
    },
    async subject(commit) {
      const { code, out } = await git([...repository, "log", "-1", "--format=%s", commit], LOCAL_MS);
      const subject = (out.split("\n")[0] ?? "").trim().slice(0, SUBJECT);
      return code === 0 && subject !== "" ? subject : "The trunk's head";
    },
  };
}
