/**
 * What `omfp:changes` shows (UI-080): the discovered or selected repository paths (UI-1263), each repository's head
 * and changed files from its status job, and the clean repositories grouped at the bottom (UI-342).
 */

import { strings } from "omfp/sdk";
import { type ChangedFile, parseStatus } from "./git.ts";

const text = strings.shell.changes;

/** A folder whose status job looks for a repository. */
export interface RepoCandidate {
  /** Where the jobs run, relative to the workspace folder: `.` for the folder itself. */
  readonly folder: string;
  /** The relative path, or the workspace folder's name for its own repository. */
  readonly name: string;
  /** The workspace folder itself (UI-341). */
  readonly isWorkspace: boolean;
}

/** One repository of the workspace. */
export interface ChangesRepo extends RepoCandidate {
  /** Checked-out branch, `detached`, or `undefined` before the status says. */
  readonly branch: string | undefined;
  /** `↑2 ↓1` when `HEAD` and its upstream differ. */
  readonly aheadBehind: string | undefined;
  /** `3 files +10 −1`, or `clean`; `undefined` until the status is read. */
  readonly summary: string | undefined;
  /** The status is read and lists no changed file. */
  readonly clean: boolean;
  /** `undefined` until the status is read, and when it could not be. */
  readonly files: readonly ChangedFile[] | undefined;
  /** Why the status could not be read (git's error): shown instead of the changes. */
  readonly error: string | undefined;
  /** When the status job that read it started (the daemon's clock): a file's diff read before is read again. */
  readonly readAt: number | null;
}

/** What a status job gave so far (a part of `useJob`'s result). */
export interface StatusRun {
  readonly status: "pending" | "running" | "succeeded" | "failed";
  readonly stdout: readonly string[];
  readonly stderr: readonly string[];
  readonly exitCode: number | null;
  readonly signal: number | null;
  readonly startedAt: number | null;
  /** Output lines the job's buffer dropped (the oldest first, the repository mark among them). */
  readonly dropped: number;
}

/** The discovered roots in order, or the one workspace-relative path chosen by the `repo` prop (at any depth). */
export function repoCandidates(
  workspacePath: string,
  discovered: readonly string[],
  only: string | undefined,
): RepoCandidate[] {
  let paths = discovered;
  if (only !== undefined) {
    const parts = only.split("/").filter((part) => part !== "" && part !== ".");
    if (only === "" || only.startsWith("/") || only.includes("\u0000") || parts.includes("..")) return [];
    paths = [parts.join("/") || "."];
  }
  const trimmed = workspacePath.replace(/\/+$/, "");
  const workspaceName = trimmed.slice(trimmed.lastIndexOf("/") + 1) || "/";
  return paths.map((folder) => ({
    folder,
    name: folder === "." ? workspaceName : folder,
    isWorkspace: folder === ".",
  }));
}

/**
 * The repository `candidate`'s status job describes: `null` once it said the folder is no repository's top,
 * `undefined` while that is not known; a repository whose status is still being read has no files yet. A status too
 * long for the job's buffer lost its start: an error, never "no repository".
 */
export function repoView(candidate: RepoCandidate, run: StatusRun): ChangesRepo | null | undefined {
  if (run.dropped > 0) {
    return {
      ...candidate,
      branch: undefined,
      readAt: run.startedAt,
      aheadBehind: undefined,
      summary: undefined,
      clean: false,
      files: undefined,
      error: text.tooLong,
    };
  }
  const reading = parseStatus(run.stdout);
  const failed = run.status === "failed";
  if (reading === undefined && !failed) {
    return run.status === "succeeded" ? null : undefined;
  }
  const branch = reading?.branch;
  const base = { ...candidate, branch: branch === null ? text.detached : branch, readAt: run.startedAt };
  if (failed) {
    const stderr = run.stderr.filter((line) => line.trim() !== "").join("\n");
    return {
      ...base,
      aheadBehind: undefined,
      summary: undefined,
      clean: false,
      files: undefined,
      error: stderr === "" ? text.exited(run.exitCode, run.signal) : stderr,
    };
  }
  const aheadBehind =
    reading !== undefined && (reading.ahead > 0 || reading.behind > 0)
      ? text.aheadBehind(reading.ahead, reading.behind)
      : undefined;
  if (reading === undefined || run.status !== "succeeded") {
    return { ...base, aheadBehind, summary: undefined, clean: false, files: undefined, error: undefined };
  }
  const { files } = reading;
  const additions = files.reduce((sum, file) => sum + file.additions, 0);
  const deletions = files.reduce((sum, file) => sum + file.deletions, 0);
  return {
    ...base,
    aheadBehind,
    summary: files.length === 0 ? text.clean : text.files(files.length, additions, deletions),
    clean: files.length === 0,
    files,
    error: undefined,
  };
}

/** What `omfp:changes` lists (UI-342). */
export interface ChangesSections {
  /**
   * The workspace folder's own repository first (UI-341), clean or not, then the repositories with changes, an error
   * or whose status is being read, in the workspace's order.
   */
  readonly listed: readonly ChangesRepo[];
  /** The other clean repositories, in the workspace's order: one collapsed group at the bottom. */
  readonly clean: readonly ChangesRepo[];
}

/**
 * Splits `repos` (in the workspace's order) into the listed repositories and the clean group (UI-342); with `only`
 * (the widget's `repo` prop) every one is listed, whatever its status.
 */
export function changesSections(repos: readonly ChangesRepo[], only: string | undefined): ChangesSections {
  if (only !== undefined) {
    return { listed: repos, clean: [] };
  }
  const own = repos.filter((repo) => repo.isWorkspace);
  const others = repos.filter((repo) => !repo.isWorkspace);
  return {
    listed: [...own, ...others.filter((repo) => !repo.clean)],
    clean: others.filter((repo) => repo.clean),
  };
}

/** A repository's file as a path of the workspace folder: under the repository's folder, or as is for the folder. */
export function workspacePath(repo: RepoCandidate, path: string): string {
  return repo.isWorkspace ? path : `${repo.folder}/${path}`;
}
