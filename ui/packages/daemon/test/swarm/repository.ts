/** A disposable Git workspace and its upstream for delivery tests (DMN-1746, DMN-1759). */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Commit } from "@omfp/protocol";

export function git(cwd: string, ...args: string[]) {
  const child = Bun.spawnSync(["git", ...args], {
    cwd,
    env: { PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
  });
  if (child.exitCode !== 0)
    throw new Error(`Fixture git ${args[0]} exited with code ${child.exitCode}. Check Git and the temporary checkout.`);
  return child.stdout.toString("utf8").trim();
}
export function commit(dir: string, file: string, value: string) {
  writeFileSync(join(dir, file), value);
  git(dir, "add", "--", file);
  git(dir, "commit", "-m", `Test ${file}`);
  return Commit(git(dir, "rev-parse", "HEAD"));
}
export function initialize(cwd: string) {
  git(cwd, "init", "--initial-branch=main");
  git(cwd, "config", "user.name", "Test");
  git(cwd, "config", "user.email", "test@example.invalid");
  git(cwd, "config", "commit.gpgsign", "false");
}
export function repository() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "omfp-repository-")));
  const cwd = join(root, "source"),
    destination = join(root, "upstream.git"),
    scratch = join(root, "private");
  mkdirSync(cwd);
  git(root, "init", "--bare", "--initial-branch=main", destination);
  initialize(cwd);
  const base = commit(cwd, "base", "base");
  const advance = () => git(cwd, "push", destination, "HEAD:refs/heads/main");
  advance();
  const target = { destination, branch: "main", check: ["git", "diff", "--exit-code"] };
  return {
    cwd,
    scratch,
    base,
    target,
    advance,
    root,
    [Symbol.dispose]() {
      rmSync(root, { recursive: true, force: true });
    },
  };
}

/** A deterministic native harness response. Only fixtures with an allocated Git branch execute it. */
export function patchResponse(cwd: string, text: string) {
  const input = /^(write|review) (panel|queue)\n/.exec(text);
  const merging = text.startsWith("Repair the integration.");
  const reviewing = text.startsWith("Review the repair.");
  if (!input?.[2] && !merging && !reviewing) return;
  const branch = git(cwd, "branch", "--show-current");
  if (!branch.startsWith("omfp/")) throw new Error("The agent didn't receive a task checkout.");
  if (merging) {
    const patches = /^Reviewed commits: ([a-f0-9 ]+)$/m.exec(text)?.[1]?.split(" ").map(Commit);
    if (!patches?.length) throw new Error("Missing the reviewed commits to repair.");
    for (const patch of patches) git(cwd, "merge", "--no-ff", "--no-edit", "-X", "theirs", "--", patch);
    return commit(cwd, "resolved", "repaired");
  }
  if (reviewing) {
    const current = git(cwd, "rev-parse", "HEAD");
    return text.includes(current) && git(cwd, "show", "HEAD:resolved") === "repaired"
      ? `APPROVE ${current}`
      : "Repair mismatch";
  }
  const file = input?.[2];
  if (!file) return;
  if (input[1] === "write") return commit(cwd, file, file);
  const head = git(cwd, "rev-parse", "HEAD");
  if (!text.includes(head) || git(cwd, "show", `HEAD:${file}`) !== file) return "Review mismatch";
  return `APPROVE ${head}`;
}
