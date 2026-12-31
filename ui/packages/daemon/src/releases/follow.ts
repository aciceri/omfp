/**
 * Following a trunk (D-43, DMN-2137): the daemon of an installation that names its trunk keeps itself on it. A look
 * asks the trunk where its head is. When the head or the installation is another than the last one dealt with, the
 * look finds or makes a release holding the head's program and has it applied, the way `releases.apply` does.
 *
 * The follower acts on a change and not on a difference (DMN-2139): a release a person applied, or an undo, stays until
 * the trunk moves or the installation changes. A release of code that is on no trunk is a trial and is taken back when
 * its time is over.
 *
 * {@link decide} is the whole policy and touches nothing. {@link look} carries it out through {@link Following}, which
 * the daemon fills with git, `evolve` and its own state, and a test with stand-ins. What a look could not do is its
 * answer, never an exception: a trunk that does not answer is asked again, a head that makes no release is not made
 * again, and anything else is tried {@link ATTEMPTS} times (DMN-2138).
 */

import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { NotReleased } from "./evolve.ts";
import { COMMIT, releasesDir } from "./store.ts";
import type { TrunkRepository } from "./trunk.ts";

/** How often a head that failed for no known reason is tried. */
export const ATTEMPTS = 3;
/** How much of a failure a state keeps. */
const REASON = 2_000;

/** What became of one head of the trunk on one installation. */
export type Outcome =
  /** A release holding the head's program was applied: it runs, or waits for its restart. */
  | { readonly kind: "applied"; readonly release: string }
  /** The installation itself is that head. */
  | { readonly kind: "installation" }
  /** The head makes no release over this installation, for a reason that holds until one of the two changes. */
  | { readonly kind: "blocked"; readonly reason: string }
  /** It failed for a reason nobody classified; `attempts` says how often by now. */
  | { readonly kind: "failed"; readonly reason: string; readonly attempts: number };

/** The last head of the trunk this daemon dealt with. */
export interface Followed {
  readonly head: string;
  /** The installation the outcome holds for (`treeDigest`). */
  readonly base: string;
  readonly outcome: Outcome;
  /** ISO 8601. */
  readonly at: string;
}

/** What runs, as far as following needs to know. */
export interface Running {
  /** The release the state names; `null` is the installation. */
  readonly release: string | null;
  /** Since when (Unix milliseconds) that release has been a trial: it was made of code that is on no trunk. */
  readonly trialSince: number | null;
}

export type Decision =
  | { readonly kind: "rest" }
  /** The head is new here, or an earlier try failed: find or make its release and apply it. */
  | { readonly kind: "handle" }
  /** A trial is over: go back to what the head gave. `null` is the installation. */
  | { readonly kind: "return"; readonly target: string | null };

/** What the head gave that a daemon can run: its release, else the installation. */
function given(outcome: Outcome): string | null {
  return outcome.kind === "applied" ? outcome.release : null;
}

/**
 * What a look does about `head` (DMN-2137 to DMN-2139). Nothing, unless the trunk moved, the installation changed, a
 * try may be repeated, or a trial has run its time.
 */
export function decide(
  head: string,
  base: string,
  followed: Followed | null,
  running: Running,
  now: number,
  trialMs: number,
): Decision {
  if (followed === null || followed.head !== head || followed.base !== base) return { kind: "handle" };
  const { outcome } = followed;
  if (outcome.kind === "failed" && outcome.attempts < ATTEMPTS) return { kind: "handle" };
  const target = given(outcome);
  if (running.trialSince !== null && running.release !== target && now - running.trialSince >= trialMs) {
    return { kind: "return", target };
  }
  return { kind: "rest" };
}

/** What a look needs from outside. */
export interface Following {
  readonly trunk: TrunkRepository;
  /** The installation this daemon was launched from (`treeDigest`). */
  readonly base: string;
  /** How long a trial may run, in milliseconds. */
  readonly trialMs: number;
  readonly now: () => number;
  readonly running: () => Running;
  readonly followed: () => Followed | null;
  readonly remember: (followed: Followed) => void;
  /** Whether the release is complete on disk. */
  readonly has: (release: string) => boolean;
  /** The digest of the program in the folder `ui`. */
  readonly digest: (ui: string) => Promise<string>;
  /** The complete release over this installation that holds exactly the program of `digest`. */
  readonly kept: (digest: string) => Promise<string | undefined>;
  /** Makes a release of the checkout in `folder`; throws {@link NotReleased} when its sources make none. */
  readonly make: (folder: string, commit: string, title: string) => Promise<string>;
  /** Makes `target` what runs, as `releases.apply` does; `null` is the installation. */
  readonly apply: (target: string | null) => Promise<void>;
  /** Runs `work` on a new empty folder and removes the folder afterwards. */
  readonly scratch: <T>(work: (folder: string) => Promise<T>) => Promise<T>;
}

/** How a look ended. */
export type Looked =
  /** The trunk did not answer: nothing changed, and the next look asks again. */
  | { readonly kind: "unreachable"; readonly detail: string }
  | { readonly kind: "rested"; readonly head: string }
  | { readonly kind: "handled"; readonly followed: Followed }
  | { readonly kind: "returned"; readonly head: string; readonly target: string | null };

/** A failure in words a state can keep: its message, bounded. Stacks and causes stay with the log. */
function reasonOf(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, REASON);
}

/** Finds or makes what holds the program of `commit`, and has it applied. */
async function handle(f: Following, commit: string, before: number): Promise<Outcome> {
  try {
    return await f.scratch(async (folder): Promise<Outcome> => {
      await f.trunk.checkout(commit, folder);
      const digest = await f.digest(join(folder, "ui"));
      if (digest === f.base) {
        await f.apply(null);
        return { kind: "installation" };
      }
      const release =
        (await f.kept(digest)) ??
        (await f.make(folder, commit, `${await f.trunk.subject(commit)} (${commit.slice(0, 8)})`));
      await f.apply(release);
      return { kind: "applied", release };
    });
  } catch (error) {
    if (error instanceof NotReleased) return { kind: "blocked", reason: reasonOf(error) };
    return { kind: "failed", reason: reasonOf(error), attempts: before + 1 };
  }
}

/** One look at the trunk. Resolves with how it ended; rejects only when its own state cannot be kept. */
export async function look(f: Following): Promise<Looked> {
  const head = await f.trunk.head();
  if (head.kind === "unreachable") return head;
  const followed = f.followed();
  const decision = decide(head.commit, f.base, followed, f.running(), f.now(), f.trialMs);
  if (decision.kind === "rest") return { kind: "rested", head: head.commit };
  // A release the trial should give way to may have been deleted since: then the head is dealt with anew.
  if (decision.kind === "return" && (decision.target === null || f.has(decision.target))) {
    await f.apply(decision.target);
    return { kind: "returned", head: head.commit, target: decision.target };
  }
  const same = followed !== null && followed.head === head.commit && followed.base === f.base;
  const before = same && followed.outcome.kind === "failed" ? followed.outcome.attempts : 0;
  const next: Followed = {
    head: head.commit,
    base: f.base,
    outcome: await handle(f, head.commit, before),
    at: new Date(f.now()).toISOString(),
  };
  f.remember(next);
  return { kind: "handled", followed: next };
}

const FILE = "trunk.json";

function object(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function parseOutcome(value: unknown): Outcome | undefined {
  const outcome = object(value);
  if (outcome === undefined) return undefined;
  const { kind, release, reason, attempts } = outcome;
  if (kind === "applied" && typeof release === "string") return { kind, release };
  if (kind === "installation") return { kind };
  if (kind === "blocked" && typeof reason === "string") return { kind, reason };
  if (kind === "failed" && typeof reason === "string" && typeof attempts === "number" && attempts >= 1) {
    return { kind, reason, attempts };
  }
  return undefined;
}

/**
 * The last head dealt with, as `<data>/releases/trunk.json` holds it; `null` when it holds none or cannot be read, so
 * that the head is dealt with anew: what holds its program is then found again, not made twice.
 */
export function readFollowed(dataDir: string): Followed | null {
  let value: Readonly<Record<string, unknown>> | undefined;
  try {
    value = object(JSON.parse(readFileSync(join(releasesDir(dataDir), FILE), "utf8")));
  } catch {
    return null;
  }
  if (value === undefined) return null;
  const { head, base, at } = value;
  const outcome = parseOutcome(value.outcome);
  if (typeof head !== "string" || !COMMIT.test(head) || typeof base !== "string" || typeof at !== "string") return null;
  return outcome === undefined ? null : { head, base, outcome, at };
}

/** Keeps `followed`, whole or not at all. The folder exists: a head was fetched into it. */
export function writeFollowed(dataDir: string, followed: Followed): void {
  const file = join(releasesDir(dataDir), FILE);
  writeFileSync(`${file}.new`, `${JSON.stringify(followed, null, 2)}\n`, { mode: 0o600 });
  renameSync(`${file}.new`, file);
}
