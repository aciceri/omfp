/** L0: the git commands of `omfp:changes` and the parsing of their output (UI-080); one test runs them on real git. */

import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DIFF_MARK,
  diffCommand,
  parseStatus,
  REPO_MARK,
  shellQuote,
  statusCommand,
  UNTRACKED_MARK,
  unquote,
} from "../../../src/widgets/changes/git.ts";

describe("parseStatus", () => {
  // spec: UI-080
  test("reads the branch, ahead/behind and the files changed since the base with their kind and counts", () => {
    const reading = parseStatus([
      REPO_MARK,
      "# branch.oid adaeb0f95470f284fb16941919cd07969433eee4",
      "# branch.head main",
      "# branch.upstream origin/main",
      "# branch.ab +2 -1",
      "1 D. N... 100644 000000 000000 4c7442bcf5 0000000000 f.txt",
      "? new it.txt",
      '? "tab\\tx.txt"',
      "? sub/b.bin",
      DIFF_MARK,
      "0\t2\tf.txt",
      "1\t0\tg.txt",
      "3\t1\tsrc/lib.rs",
      "-\t-\timage.png",
      " delete mode 100644 f.txt",
      " create mode 100644 g.txt",
      " mode change 100644 => 100755 src/lib.rs",
      UNTRACKED_MARK,
      "new it.txt:3",
      "tab\tx.txt:1",
      "sub/b.bin:0",
    ]);
    expect(reading).toEqual({
      branch: "main",
      ahead: 2,
      behind: 1,
      files: [
        { path: "f.txt", status: "deleted", additions: 0, deletions: 2 },
        { path: "g.txt", status: "added", additions: 1, deletions: 0 },
        // Binary: no line counts.
        { path: "image.png", status: "modified", additions: 0, deletions: 0 },
        { path: "new it.txt", status: "untracked", additions: 3, deletions: 0 },
        { path: "src/lib.rs", status: "modified", additions: 3, deletions: 1 },
        { path: "sub/b.bin", status: "untracked", additions: 0, deletions: 0 },
        { path: "tab\tx.txt", status: "untracked", additions: 1, deletions: 0 },
      ],
    });
  });

  // spec: UI-080
  test("before the first commit every file is added; a detached HEAD has no branch; no upstream, no ahead/behind", () => {
    expect(
      parseStatus([
        REPO_MARK,
        "# branch.oid (initial)",
        "# branch.head trunk",
        "1 A. N... 000000 100644 100644 0000000 7898192 a.txt",
        "? s/b",
        DIFF_MARK,
        "1\t0\ta.txt",
        " create mode 100644 a.txt",
        UNTRACKED_MARK,
        "s/b:1",
      ]),
    ).toEqual({
      branch: "trunk",
      ahead: 0,
      behind: 0,
      files: [
        { path: "a.txt", status: "added", additions: 1, deletions: 0 },
        { path: "s/b", status: "untracked", additions: 1, deletions: 0 },
      ],
    });
    expect(parseStatus([REPO_MARK, "# branch.oid 517d295c", "# branch.head (detached)", DIFF_MARK])).toEqual({
      branch: null,
      ahead: 0,
      behind: 0,
      files: [],
    });
  });

  // spec: UI-080
  test("nothing printed is no repository; a status still printing has what came so far", () => {
    expect(parseStatus([])).toBeUndefined();
    expect(parseStatus([REPO_MARK, "# branch.head main"])).toEqual({ branch: "main", ahead: 0, behind: 0, files: [] });
    // With no untracked file, `grep` reads its empty input: not a file of the repository.
    expect(parseStatus([REPO_MARK, DIFF_MARK, UNTRACKED_MARK, "(standard input):0"])?.files).toEqual([]);
  });

  // spec: UI-080
  test("paths git quotes are unquoted: escapes and octal UTF-8 bytes", () => {
    expect(unquote("plain name.txt")).toBe("plain name.txt");
    expect(unquote('"tab\\there"')).toBe("tab\there");
    expect(unquote('"say \\"hi\\"\\\\"')).toBe('say "hi"\\');
    expect(unquote('"\\303\\251t\\303\\251.txt"')).toBe("été.txt");
    expect(unquote('"ü\\001"')).toBe("ü\u0001");
  });
});

describe("commands", () => {
  // spec: UI-080
  test("folder names and paths are single words of sh, whatever they hold", () => {
    expect(shellQuote("it's $HOME;x")).toBe(String.raw`'it'\''s $HOME;x'`);
    expect(statusCommand("it's")).toContain(String.raw`cd './it'\''s'`);
    expect(statusCommand(".")).toContain("cd './.'");
    expect(diffCommand("fe", "a b;c.txt", false)).toContain(`-- 'a b;c.txt'`);
    // An untracked file has no base: against nothing, `git diff`'s exit code 1 (the files differ) being success.
    expect(diffCommand("fe", "new.txt", true)).toContain("--no-index -- /dev/null 'new.txt'; [ $? -le 1 ]");
  });

  // spec: UI-080
  test("on real git: a repository's status since the merge base with its upstream, its file's patch; other folders print nothing", () => {
    const root = mkdtempSync(join(tmpdir(), "omfp-changes-"));
    const env = {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: root,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_NAME: "omfp",
      GIT_AUTHOR_EMAIL: "omfp@example.com",
      GIT_COMMITTER_NAME: "omfp",
      GIT_COMMITTER_EMAIL: "omfp@example.com",
    };
    const sh = (command: string, cwd: string) => {
      const run = Bun.spawnSync(["sh", "-c", command], { cwd, env });
      if (run.exitCode !== 0) {
        throw new Error(`${command}: ${run.stderr.toString()}`);
      }
      return run.stdout.toString();
    };
    try {
      const upstream = join(root, "up");
      const ws = join(root, "ws");
      mkdirSync(upstream);
      mkdirSync(join(ws, "plain"), { recursive: true });
      writeFileSync(join(upstream, "f.txt"), "one\ntwo\n");
      sh("git init -q -b main && git add . && git commit -qm one", upstream);
      sh(`git clone -q ${shellQuote(upstream)} fe`, ws);
      const fe = join(ws, "fe");
      writeFileSync(join(fe, "f.txt"), "one\nthree\n");
      sh("git commit -qam two", fe);
      writeFileSync(join(fe, "g.txt"), "x\n");
      writeFileSync(join(fe, "new it.txt"), "a\nb\nc\n");
      mkdirSync(join(fe, "sub"));

      expect(parseStatus(sh(statusCommand("fe"), ws).replace(/\n$/, "").split("\n"))).toEqual({
        branch: "main",
        ahead: 1,
        behind: 0,
        files: [
          // Committed since the merge base, not pushed.
          { path: "f.txt", status: "modified", additions: 1, deletions: 1 },
          { path: "g.txt", status: "untracked", additions: 1, deletions: 0 },
          { path: "new it.txt", status: "untracked", additions: 3, deletions: 0 },
        ],
      });
      const patch = sh(diffCommand("fe", "f.txt", false), ws);
      expect(patch).toContain("@@ -1,2 +1,2 @@\n one\n-two\n+three\n");
      expect(sh(diffCommand("fe", "new it.txt", true), ws)).toContain("+++ b/new it.txt");
      // The workspace folder is no repository, nor a plain folder, a missing one or a repository's subdirectory.
      for (const folder of [".", "plain", "gone", "fe/sub"]) {
        expect(sh(statusCommand(folder), ws)).toBe("");
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
