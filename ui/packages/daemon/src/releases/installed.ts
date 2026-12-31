/**
 * The installed omfp beside the one that runs (D-43, DMN-2141). A daemon run as a service is started by a command
 * that a package manager replaces while the daemon runs. The daemon asks that command which installation it is
 * (`omfp evolve --base`), and when it is another than the one it was launched from, leaves once nothing runs, so that
 * the service manager starts the installed one.
 *
 * Leaving must not repeat (DMN-2142). Before the daemon leaves it writes down what it leaves for, in
 * `<data>/releases/relaunch.json`. A daemon that starts and finds the command unchanged, while it is itself not what
 * the command names, knows that leaving did not help: the service starts something else. It stays, and says so, until
 * the command changes.
 *
 * {@link judge} is the rule and touches nothing. What it is told comes through {@link Probe}, which asks the real
 * command, or a stand-in in tests. Nothing here waits longer than its time, and what the command prints is read as
 * exactly one digest or as nothing.
 */

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { releasesDir } from "./store.ts";

/** How long a link gets to say where it leads. */
const RESOLVE_MS = 5_000;
/** How long the installed command gets to say which installation it is. */
const BASE_MS = 30_000;
/** An installation's digest: what `treeDigest` gives, and nothing else. */
const DIGEST = /^[0-9a-f]{64}$/;

/** What the daemon asks of the installed command. */
export interface Probe {
  /** Where `command` leads once every link is followed; `undefined` when it leads nowhere or did not say in time. */
  readonly resolve: (command: string) => Promise<string | undefined>;
  /** The digest `command evolve --base` prints; `undefined` when it prints anything else, fails or takes too long. */
  readonly base: (command: string) => Promise<string | undefined>;
}

/** `work`, or `undefined` once `ms` have passed: nobody waits for an answer that does not come. */
async function within<T>(ms: number, work: Promise<T>): Promise<T | undefined> {
  let timer: Timer | undefined;
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(resolve, ms, undefined);
  });
  try {
    return await Promise.race([work.catch(() => undefined), late]);
  } finally {
    clearTimeout(timer);
  }
}

/** The digest in what a command printed: exactly 64 lower-case hexadecimal characters on one line, or none. */
export function digestIn(printed: string): string | undefined {
  const line = printed.endsWith("\n") ? printed.slice(0, -1) : printed;
  return DIGEST.test(line) ? line : undefined;
}

/** Asks the real command: where it leads within `resolveMs`, which installation it is within `baseMs`. */
export function probing(resolveMs: number, baseMs: number): Probe {
  return {
    resolve: (command) => within(resolveMs, realpath(command)),
    async base(command) {
      let run: ReturnType<typeof Bun.spawn<"ignore", "pipe", "ignore">>;
      try {
        // Its own places are of no concern to the question, and it must not reach this daemon.
        const { OMFP_URL: _url, OMFP_TOKEN: _token, ...env } = process.env;
        run = Bun.spawn([command, "evolve", "--base"], { stdin: "ignore", stdout: "pipe", stderr: "ignore", env });
      } catch {
        return undefined;
      }
      const answered = await within(baseMs, Promise.all([new Response(run.stdout).text(), run.exited]));
      if (answered === undefined) {
        run.kill("SIGKILL");
        return undefined;
      }
      const [printed, code] = answered;
      return code === 0 ? digestIn(printed) : undefined;
    },
  };
}

/** Asks the real command, each question within its time. */
export const systemProbe: Probe = probing(RESOLVE_MS, BASE_MS);

/** What the daemon left for, the last time it left. */
export interface Left {
  /** Where the installed command led. */
  readonly target: string;
  /** The installation it named. */
  readonly digest: string;
  /** ISO 8601. */
  readonly at: string;
}

const FILE = "relaunch.json";

/** What `<data>/releases/relaunch.json` holds; `null` when it holds nothing that fits. */
export function readLeft(dataDir: string): Left | null {
  try {
    const value: unknown = JSON.parse(readFileSync(join(releasesDir(dataDir), FILE), "utf8"));
    if (typeof value !== "object" || value === null) return null;
    const { target, digest, at } = value as Record<string, unknown>;
    if (typeof target !== "string" || typeof digest !== "string" || typeof at !== "string") return null;
    return DIGEST.test(digest) ? { target, digest, at } : null;
  } catch {
    return null;
  }
}

/** Keeps `left`, whole or not at all; throws when it cannot, and then nobody leaves. */
export function writeLeft(dataDir: string, left: Left): void {
  const file = join(releasesDir(dataDir), FILE);
  mkdirSync(releasesDir(dataDir), { recursive: true, mode: 0o700 });
  writeFileSync(`${file}.new`, `${JSON.stringify(left, null, 2)}\n`, { mode: 0o600 });
  renameSync(`${file}.new`, file);
}

export function clearLeft(dataDir: string): void {
  rmSync(join(releasesDir(dataDir), FILE), { force: true });
}

/** What the installed command is to the daemon that runs. */
export type Judged =
  /** It names the installation that runs. */
  | { readonly kind: "same" }
  /** It names another one: the daemon moves to it when nothing runs. */
  | { readonly kind: "pending" }
  /** The daemon left for exactly this before, and was started as something else again: leaving does not help. */
  | { readonly kind: "stuck"; readonly left: Left };

/** The rule (DMN-2141, DMN-2142): `launched` runs, the command leads to `target` and names `digest`. */
export function judge(launched: string, target: string, digest: string, left: Left | null): Judged {
  if (digest === launched) return { kind: "same" };
  if (left !== null && left.target === target && left.digest === digest) return { kind: "stuck", left };
  return { kind: "pending" };
}

/** What a look at the installed command found. */
export type Installed =
  /** Nothing can be said, in words: the daemon adopts nothing. */
  | { readonly kind: "unknown"; readonly problem: string }
  | { readonly kind: "same"; readonly digest: string }
  | { readonly kind: "pending"; readonly target: string; readonly digest: string }
  | { readonly kind: "stuck"; readonly target: string; readonly digest: string; readonly problem: string };

/**
 * Looks at `command` for a daemon launched from `launched`. Forgets what the daemon left for as soon as that no
 * longer explains anything: the command changed, or the daemon is what it names.
 */
export async function inspect(command: string, launched: string, dataDir: string, probe: Probe): Promise<Installed> {
  const target = await probe.resolve(command);
  if (target === undefined) {
    return { kind: "unknown", problem: `The installed command ${command} leads nowhere, so nothing is adopted.` };
  }
  const digest = await probe.base(command);
  if (digest === undefined) {
    return {
      kind: "unknown",
      problem: `The installed command ${command} did not say which installation it is (\`evolve --base\`), so nothing is adopted. It may be older than this daemon.`,
    };
  }
  const left = readLeft(dataDir);
  const judged = judge(launched, target, digest, left);
  if (judged.kind !== "stuck" && left !== null) clearLeft(dataDir);
  if (judged.kind === "same") return { kind: "same", digest };
  if (judged.kind === "pending") return { kind: "pending", target, digest };
  return {
    kind: "stuck",
    target,
    digest,
    problem: `The service starts another installation than the one the installed command names. ${command} leads to ${target} and names ${digest}. This daemon left for it at ${judged.left.at} and was started as ${launched} again, so it stays. Check which command the service starts.`,
  };
}
