/**
 * The git commands `omfp:changes` runs as jobs (`useJob`: `sh -c` in the workspace folder) and the parsing of their
 * output (UI-080). Output is read in machine formats with `core.quotepath` off, so user configuration (colours,
 * pagers, external diff drivers, path quoting) does not change it; paths git still quotes (control characters, `"`,
 * `\`) are unquoted. Changes are counted from the merge base with the upstream (else `HEAD`; before the first commit,
 * the empty tree: every file added), uncommitted and untracked files included.
 */

/** A file's kind of change since the merge base. */
export type ChangeKind = "added" | "modified" | "deleted" | "untracked";

/** One changed file. */
export interface ChangedFile {
  /** Path in the repository. */
  readonly path: string;
  readonly status: ChangeKind;
  /** Lines added and removed; 0 for a binary file. */
  readonly additions: number;
  readonly deletions: number;
}

/** What the status job read of a repository. */
export interface RepoReading {
  /**
   * The checked-out branch (the one to be born before the first commit); `null` on a detached `HEAD`, `undefined`
   * while the status has not said yet.
   */
  readonly branch: string | null | undefined;
  /** Commits on `HEAD` not on its upstream, and on the upstream not on `HEAD`; 0 without an upstream. */
  readonly ahead: number;
  readonly behind: number;
  /** The changed files, by path. */
  readonly files: readonly ChangedFile[];
}

/** Lines the status job prints before each part of its output. */
export const REPO_MARK = "::repo";
export const DIFF_MARK = "::diff";
export const UNTRACKED_MARK = "::untracked";

/** `value` as one word of `sh`. */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/** Into the folder (`.` is the workspace folder) with git's options for reading; prints nothing. */
function enter(folder: string): string[] {
  return [
    `cd ${shellQuote(`./${folder}`)} 2>/dev/null || exit 0`,
    "export LC_ALL=C GIT_OPTIONAL_LOCKS=0",
    "unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_COMMON_DIR",
    "command -v git >/dev/null || { echo 'git: command not found' >&2; exit 127; }",
  ];
}

/** Sets `base`: the merge base with the upstream, else `HEAD`, else (no commit yet) the empty tree. */
const BASE =
  "base=$(git merge-base '@{upstream}' HEAD 2>/dev/null) || base=$(git rev-parse -q --verify 'HEAD^{commit}') ||" +
  " base=$(git hash-object -t tree /dev/null) || exit";

const DIFF = "git --literal-pathspecs -c core.quotepath=off diff --no-ext-diff --no-color --no-renames";

/**
 * The status job of `folder` (`.` for the workspace folder): nothing when it is not the top of a git working tree (a
 * plain folder, or a subdirectory of the workspace folder's repository); else {@link REPO_MARK}, `git status
 * --porcelain=v2 --branch`, {@link DIFF_MARK}, the numstat and summary of the changes since the base, then
 * {@link UNTRACKED_MARK} and `<path>:<lines>` per untracked file (0 for a binary one).
 */
export function statusCommand(folder: string): string {
  return [
    ...enter(folder),
    "top=$(git rev-parse --show-toplevel 2>&1) ||" +
      ' { case $top in *"not a git repository"*) exit 0;; esac; echo "$top" >&2; exit 1; }',
    '[ "$top" = "$(pwd -P)" ] || exit 0',
    `echo ${REPO_MARK}`,
    "git -c core.quotepath=off status --porcelain=v2 --branch --untracked-files=all || exit",
    BASE,
    `echo ${DIFF_MARK}`,
    `${DIFF} --numstat --summary "$base" || exit`,
    `echo ${UNTRACKED_MARK}`,
    "git ls-files -z --others --exclude-standard | xargs -0 grep -IHc -e '' -- 2>/dev/null",
    "exit 0",
  ].join("\n");
}

/** The job printing the unified patch of `path` in the repository at `folder`, since the same base as its status. */
export function diffCommand(folder: string, path: string, untracked: boolean): string {
  const quoted = shellQuote(path);
  return [
    ...enter(folder),
    untracked
      ? // `--no-index` exits with 1 when the files differ.
        `${DIFF} --no-index -- /dev/null ${quoted}; [ $? -le 1 ]`
      : `${BASE}\n${DIFF} "$base" -- ${quoted}`,
  ].join("\n");
}

/** The patch a diff job printed, its lines joined again. */
export function patchOf(stdout: readonly string[]): string {
  return stdout.length === 0 ? "" : `${stdout.join("\n")}\n`;
}

/** Byte values of git's one-letter escapes. */
const ESCAPES: Readonly<Record<string, number>> = {
  a: 7,
  b: 8,
  t: 9,
  n: 10,
  v: 11,
  f: 12,
  r: 13,
  '"': 34,
  "\\": 92,
};

/** A path as git wrote it, unquoted when git quoted it (`"tab\there"`, octal escapes for bytes). */
export function unquote(path: string): string {
  if (path.length < 2 || !path.startsWith('"') || !path.endsWith('"')) {
    return path;
  }
  const body = path.slice(1, -1);
  const encoder = new TextEncoder();
  const bytes: number[] = [];
  let index = 0;
  while (index < body.length) {
    if (body[index] === "\\") {
      const octal = /^[0-7]{3}/.exec(body.slice(index + 1, index + 4));
      if (octal !== null) {
        bytes.push(Number.parseInt(octal[0], 8));
        index += 4;
        continue;
      }
      const escaped = ESCAPES[body[index + 1] ?? ""];
      if (escaped !== undefined) {
        bytes.push(escaped);
        index += 2;
        continue;
      }
    }
    const piece = String.fromCodePoint(body.codePointAt(index) ?? 0);
    bytes.push(...encoder.encode(piece));
    index += piece.length;
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

const NUMSTAT = /^(\d+|-)\t(\d+|-)\t(.*)$/;
const SUMMARY = /^ (create|delete) mode \d+ (.*)$/;
const AHEAD_BEHIND = /^# branch\.ab \+(\d+) -(\d+)$/;

/**
 * The repository the status job's standard output (from {@link statusCommand}) describes, as far as it was printed;
 * `undefined` when the folder is not a repository's top (nothing printed).
 */
export function parseStatus(stdout: readonly string[]): RepoReading | undefined {
  const start = stdout.indexOf(REPO_MARK);
  if (start < 0) {
    return undefined;
  }
  let section: "status" | "diff" | "untracked" = "status";
  let branch: string | null | undefined;
  let ahead = 0;
  let behind = 0;
  const changed = new Map<string, { additions: number; deletions: number }>();
  const kinds = new Map<string, ChangeKind>();
  const untracked: string[] = [];
  const lines = new Map<string, number>();
  for (const line of stdout.slice(start + 1)) {
    if (line === DIFF_MARK) {
      section = "diff";
    } else if (line === UNTRACKED_MARK) {
      section = "untracked";
    } else if (section === "status") {
      if (line.startsWith("# branch.head ")) {
        const head = line.slice("# branch.head ".length);
        branch = head === "(detached)" ? null : head;
      } else if (line.startsWith("? ")) {
        untracked.push(unquote(line.slice(2)));
      } else {
        const counts = AHEAD_BEHIND.exec(line);
        if (counts !== null) {
          ahead = Number(counts[1]);
          behind = Number(counts[2]);
        }
      }
    } else if (section === "diff") {
      const numstat = NUMSTAT.exec(line);
      const summary = numstat === null ? SUMMARY.exec(line) : null;
      if (numstat !== null) {
        // `-`: a binary file.
        const [, added = "-", removed = "-", path = ""] = numstat;
        changed.set(unquote(path), {
          additions: added === "-" ? 0 : Number(added),
          deletions: removed === "-" ? 0 : Number(removed),
        });
      } else if (summary !== null) {
        kinds.set(unquote(summary[2] ?? ""), summary[1] === "create" ? "added" : "deleted");
      }
    } else {
      // `grep -c` writes `<path>:<count>`: the count follows the last colon.
      const colon = line.lastIndexOf(":");
      const value = Number(line.slice(colon + 1));
      if (colon > 0 && Number.isInteger(value)) {
        lines.set(line.slice(0, colon), value);
      }
    }
  }
  const files = new Map<string, ChangedFile>();
  for (const [path, counts] of changed) {
    files.set(path, { path, status: kinds.get(path) ?? "modified", ...counts });
  }
  for (const path of untracked) {
    if (!files.has(path)) {
      files.set(path, { path, status: "untracked", additions: lines.get(path) ?? 0, deletions: 0 });
    }
  }
  const sorted = [...files.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { branch, ahead, behind, files: sorted };
}
