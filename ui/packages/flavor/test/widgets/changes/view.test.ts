/** L0: what `omfp:changes` shows (UI-080): the folders it looks in, each repository from its status job, the
 * sections and when to refresh. */

import { describe, expect, test } from "bun:test";
import { changeRunsKey } from "../../../../app/src/sdk/change-runs.ts";
import { fixture, fixtureUntil, isEvent } from "../../../../app/test/widgets/chat/fixtures.ts";
import { DIFF_MARK, REPO_MARK, UNTRACKED_MARK } from "../../../src/widgets/changes/git.ts";
import {
  type ChangesRepo,
  changesSections,
  type RepoCandidate,
  repoCandidates,
  repoView,
  type StatusRun,
  workspacePath,
} from "../../../src/widgets/changes/view.ts";

const FE: RepoCandidate = { folder: "fe", name: "fe", isWorkspace: false };

const CHANGED = [
  REPO_MARK,
  "# branch.head feat",
  "# branch.ab +2 -1",
  "? notes.txt",
  DIFF_MARK,
  "3\t1\tsrc/lib.rs",
  "-\t-\tlogo.png",
  UNTRACKED_MARK,
  "notes.txt:7",
];

const CLEAN = [REPO_MARK, "# branch.head main", DIFF_MARK, UNTRACKED_MARK];

/** A status job in `status` that printed `stdout` and `stderr`, started at 5. */
function run(status: StatusRun["status"], stdout: readonly string[], stderr: readonly string[] = []): StatusRun {
  const exitCode = status === "failed" ? 128 : status === "succeeded" ? 0 : null;
  return { status, stdout, stderr, exitCode, signal: null, startedAt: 5, dropped: 0 };
}

/** A repository the test knows was found. */
function known(repo: ChangesRepo | null | undefined): ChangesRepo {
  if (repo === null || repo === undefined) {
    throw new Error("no repository");
  }
  return repo;
}

/** A folder named `name`. */
function candidate(name: string): RepoCandidate {
  return { folder: name, name, isWorkspace: false };
}

describe("changes", () => {
  // spec: UI-1263, UI-341
  test("repository paths keep same-named nested repositories distinct; a repo prop is a workspace-relative path", () => {
    expect(repoCandidates("/workspaces/w1", [".", "a/be", "b/be"], undefined)).toEqual([
      { folder: ".", name: "w1", isWorkspace: true },
      { folder: "a/be", name: "a/be", isWorkspace: false },
      { folder: "b/be", name: "b/be", isWorkspace: false },
    ]);
    expect(repoCandidates("/workspaces/w1", [], "./b/be/")).toEqual([
      { folder: "b/be", name: "b/be", isWorkspace: false },
    ]);
    expect(repoCandidates("/workspaces/w1", [], ".")).toEqual([{ folder: ".", name: "w1", isWorkspace: true }]);
    expect(repoCandidates("/workspaces/w1", [], "../outside")).toEqual([]);
    expect(repoCandidates("/workspaces/w1", [], "/outside")).toEqual([]);
    // A repository's file as a path of the workspace folder.
    const root = { folder: ".", name: "w1", isWorkspace: true };
    expect([workspacePath(FE, "src/lib.rs"), workspacePath(root, "a.rs")]).toEqual(["fe/src/lib.rs", "a.rs"]);
  });

  // spec: UI-080
  test("a repository lists its changed files with +/− counts, totals, branch and ahead/behind", () => {
    expect(repoView(FE, run("succeeded", CHANGED))).toEqual({
      ...FE,
      branch: "feat",
      aheadBehind: "↑2 ↓1",
      summary: "3 files +10 −1",
      clean: false,
      files: [
        { path: "logo.png", status: "modified", additions: 0, deletions: 0 },
        { path: "notes.txt", status: "untracked", additions: 7, deletions: 0 },
        { path: "src/lib.rs", status: "modified", additions: 3, deletions: 1 },
      ],
      error: undefined,
      readAt: 5,
    });
  });

  // spec: UI-080
  test("a clean repository says so; a detached HEAD says so in place of a branch", () => {
    const repo = known(repoView(FE, run("succeeded", [REPO_MARK, "# branch.head (detached)", DIFF_MARK])));
    expect([repo.branch, repo.aheadBehind, repo.summary, repo.clean, repo.files]).toEqual([
      "detached",
      undefined,
      "clean",
      true,
      [],
    ]);
  });

  // spec: UI-080
  test("unknown until the job says; no repository when it printed nothing; files unknown while it runs", () => {
    expect([
      repoView(FE, run("pending", [])),
      repoView(FE, run("running", [])),
      repoView(FE, run("succeeded", [])),
    ]).toEqual([undefined, undefined, null]);
    const reading = known(repoView(FE, run("running", [REPO_MARK, "# branch.head feat"])));
    expect([reading.branch, reading.summary, reading.clean, reading.files, reading.error]).toEqual([
      "feat",
      undefined,
      false,
      undefined,
      undefined,
    ]);
  });

  // spec: UI-080
  test("a failed status job carries git's error and no changes, not a clean status", () => {
    const failed = known(repoView(FE, run("failed", [REPO_MARK], ["", "fatal: bad object HEAD"])));
    expect([failed.branch, failed.summary, failed.clean, failed.files, failed.error]).toEqual([
      undefined,
      undefined,
      false,
      undefined,
      "fatal: bad object HEAD",
    ]);
    // Without a word on its standard error, before the mark too (no git at all).
    expect(repoView(FE, run("failed", []))?.error).toBe("exited with code 128");
    // A status longer than the job keeps lost its mark: an error, never "no repository".
    const long = known(repoView(FE, { ...run("succeeded", ["?? a.txt"]), dropped: 3 }));
    expect([long.clean, long.files, long.error]).toEqual([
      false,
      undefined,
      "too many changes to list (the git status is longer than a job keeps)",
    ]);
    // Not clean: it stays listed rather than going to the clean group (UI-342).
    const sections = changesSections([failed, known(repoView(candidate("be"), run("succeeded", CLEAN)))], undefined);
    expect([sections.listed.map((row) => row.name), sections.clean.map((row) => row.name)]).toEqual([["fe"], ["be"]]);
  });

  // spec: UI-342, UI-341
  test("the clean repositories go to one group at the bottom; the workspace folder's own stays first, clean or not", () => {
    const ahead = [REPO_MARK, "# branch.head main", "# branch.ab +3 -0", DIFF_MARK, UNTRACKED_MARK];
    const repos = [
      known(repoView(candidate("api"), run("succeeded", CLEAN))),
      known(repoView(candidate("fe"), run("succeeded", CHANGED))),
      known(repoView(candidate("be"), run("succeeded", ahead))),
      // The workspace folder's own repository comes after others here: it is still listed first.
      known(repoView({ folder: ".", name: "geo", isWorkspace: true }, run("succeeded", CLEAN))),
      known(repoView(candidate("docs"), run("running", [REPO_MARK]))),
    ];
    const sections = changesSections(repos, undefined);
    // `docs` is being read: listed, not counted as clean.
    expect([sections.listed.map((row) => row.name), sections.clean.map((row) => row.name)]).toEqual([
      ["geo", "fe", "docs"],
      ["api", "be"],
    ]);
    expect(sections.clean.map((row) => row.aheadBehind)).toEqual([undefined, "↑3 ↓0"]);
    // With a repo prop (the folders already narrowed to it) the repository is listed, clean, and nothing is grouped.
    const only = changesSections([known(repoView(candidate("be"), run("succeeded", CLEAN)))], "be");
    expect([only.listed.map((row) => [row.name, row.clean]), only.clean.length]).toEqual([[["be", true]], 0]);
  });

  // spec: UI-080
  test("the refresh key changes when an edit, write or bash run ends, not while it runs", () => {
    const running = fixtureUntil("bash_tool_call", isEvent("tool_execution_end"));
    expect(running.tools.map((tool) => tool.status)).toEqual(["running"]);
    expect(changeRunsKey(running.tools)).toBe("");
    expect(changeRunsKey(fixture("bash_tool_call").tools)).toBe("call_bash_1");
    expect(changeRunsKey(undefined)).toBe("");
    // Reads never refresh the changes; failed edits do (a partial edit may have happened).
    expect(changeRunsKey(fixture("read_tool_calls").tools)).toBe("");
    expect(changeRunsKey(fixture("edit_tool_calls").tools)).toBe("call_edit_1 call_edit_2");
    expect(changeRunsKey(fixture("write_tool_calls").tools)).toBe("call_write_1 call_write_2");
  });
});
