/**
 * The releases kept beside an installation (D-41), in `<data>/releases/`: one folder per release, made complete under
 * another name and then renamed, and `state.json`, which names the one in use. A release belongs to the installation it
 * was made over: another installation runs its own program and only lists them. While a daemon runs, only it writes the
 * state; between two runs, only its launcher does.
 */

import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Where a release's program came from, as `omfp evolve` established it when it made the release (D-43, DMN-2135).
 * A release that is `landed` stood on a commit of the installation's trunk with nothing edited beside it, so it always
 * names that commit. Any other one is a trial, and a folder that is no git checkout has no commit to name.
 */
export type Source =
  | { readonly commit: string; readonly landed: true }
  | { readonly commit: string | null; readonly landed: false };

/** One release, as `release.json` in its folder says. */
export interface Release {
  readonly id: string;
  readonly title: string;
  /** ISO 8601. */
  readonly createdAt: string;
  /** The installation it was made over (`treeDigest`). */
  readonly base: string;
  /** What a daemon running it has loaded (`logicDigest`). */
  readonly logic: string;
  /** Absent for a release made without a trunk to measure against, and for one made before releases named it. */
  readonly source?: Source;
}

/** Which release runs. `null` is the installation itself. */
export interface State {
  readonly current: string | null;
  /** Where an undo goes. */
  readonly previous: string | null;
  /** The current one has not yet run long enough to be trusted: a crash goes back to `previous`. */
  readonly trial: boolean;
  /** The last release that was taken back because it did not run. */
  readonly problem: { readonly release: string; readonly message: string } | null;
}

export const NO_RELEASE: State = { current: null, previous: null, trial: false, problem: null };

/** The releases kept besides the ones in use. */
const KEPT = 5;
const ID = /^[0-9]{8}-[0-9]{6}-[0-9a-f]{8}$/;

export const releasesDir = (dataDir: string): string => join(dataDir, "releases");
export const releaseDir = (dataDir: string, id: string): string => join(releasesDir(dataDir), id);
export const releaseUi = (dataDir: string, id: string): string => join(releaseDir(dataDir, id), "ui");
export const releaseWeb = (dataDir: string, id: string): string => join(releaseDir(dataDir, id), "web");

/** A new release's name: when it was made, then what it holds. */
export function releaseId(at: Date, digest: string): string {
  const [day = "", time = ""] = at.toISOString().split("T");
  return `${day.replaceAll("-", "")}-${time.slice(0, 8).replaceAll(":", "")}-${digest.slice(0, 8)}`;
}

function object(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

const optionalId = (value: unknown): value is string | null =>
  value === null || (typeof value === "string" && ID.test(value));

/** A git commit's name: SHA-1 or SHA-256, in full. */
export const COMMIT = /^([0-9a-f]{40}|[0-9a-f]{64})$/;

/** The source `value` names. One that does not fit is no source: the release itself stays usable (DMN-2135). */
function parseSource(value: unknown): Source | undefined {
  const source = object(value);
  if (source === undefined) return undefined;
  const { commit, landed } = source;
  if (typeof commit === "string" && COMMIT.test(commit) && typeof landed === "boolean") {
    return landed ? { commit, landed } : { commit, landed };
  }
  return commit === null && landed === false ? { commit, landed } : undefined;
}

function parseRelease(text: string): Release | undefined {
  const value = object(JSON.parse(text));
  if (value === undefined) return undefined;
  const { id, title, createdAt, base, logic } = value;
  if (typeof id !== "string" || !ID.test(id) || typeof title !== "string" || typeof createdAt !== "string")
    return undefined;
  if (typeof base !== "string" || typeof logic !== "string") return undefined;
  const source = parseSource(value.source);
  return { id, title, createdAt, base, logic, ...(source === undefined ? {} : { source }) };
}

function parseState(text: string): State | undefined {
  const value = object(JSON.parse(text));
  if (value === undefined) return undefined;
  const { current, previous, trial, problem } = value;
  if (!optionalId(current) || !optionalId(previous) || typeof trial !== "boolean") return undefined;
  const failed = object(problem);
  return {
    current,
    previous,
    trial,
    problem:
      typeof failed?.release === "string" && typeof failed.message === "string"
        ? { release: failed.release, message: failed.message }
        : null,
  };
}

function missing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

/** The release `id`; `undefined` when its folder is gone or was never completed. */
export function readRelease(dataDir: string, id: string): Release | undefined {
  if (!ID.test(id)) return undefined;
  try {
    const release = parseRelease(readFileSync(join(releaseDir(dataDir, id), "release.json"), "utf8"));
    return release?.id === id ? release : undefined;
  } catch (error) {
    if (missing(error) || error instanceof SyntaxError) return undefined;
    throw error;
  }
}

/** Every complete release, the newest first. */
export function listReleases(dataDir: string): Release[] {
  let names: string[];
  try {
    names = readdirSync(releasesDir(dataDir));
  } catch (error) {
    if (missing(error)) return [];
    throw error;
  }
  return names
    .filter((name) => ID.test(name))
    .sort()
    .reverse()
    .flatMap((id) => readRelease(dataDir, id) ?? []);
}

/** The state; an absent or unreadable file runs the installation, which always works. */
export function readState(dataDir: string): State {
  try {
    return parseState(readFileSync(join(releasesDir(dataDir), "state.json"), "utf8")) ?? NO_RELEASE;
  } catch (error) {
    if (missing(error) || error instanceof SyntaxError) return NO_RELEASE;
    throw error;
  }
}

export function writeState(dataDir: string, state: State): void {
  const file = join(releasesDir(dataDir), "state.json");
  mkdirSync(releasesDir(dataDir), { recursive: true, mode: 0o700 });
  writeFileSync(`${file}.new`, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  renameSync(`${file}.new`, file);
}

/**
 * Moves to `target`, `null` for the installation. An undo comes back to where this leaves, or past it when that one
 * never `ran`.
 */
export function moveTo(state: State, target: string | null, ran: boolean): State {
  return { current: target, previous: ran ? state.current : state.previous, trial: false, problem: null };
}

/** Goes back to the version before; a second undo returns, unless the version left never `ran`. */
export function undone(state: State, ran: boolean): State {
  return { current: state.previous, previous: ran ? state.current : null, trial: false, problem: null };
}

/** The state after the current release did not run: the one before, itself on trial since only the installation is sure. */
export function takenBack(state: State, message: string): State {
  if (state.current === null) return state;
  return {
    current: state.previous,
    previous: null,
    trial: state.previous !== null,
    problem: { release: state.current, message },
  };
}

/** Deletes the oldest releases beyond the few kept, never one in `used`. */
export function pruneReleases(dataDir: string, used: readonly (string | null)[]): void {
  const spare = listReleases(dataDir).filter(({ id }) => !used.includes(id));
  for (const { id } of spare.slice(KEPT)) rmSync(releaseDir(dataDir, id), { recursive: true, force: true });
}
