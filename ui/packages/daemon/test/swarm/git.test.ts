import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Tested } from "@omfp/protocol";
import { ulid } from "../../src/kernel/ids.ts";
import { Git } from "../../src/swarm/git.ts";
import { publish } from "../../src/swarm/publish.ts";
import { commit, git, repository } from "./repository.ts";

function check() {
  const controller = new AbortController();
  const saved: Tested[] = [];
  const problems: string[] = [];
  return {
    controller,
    claim: { current: () => !controller.signal.aborted, record: (t: Tested) => saved.push(t) },
    problems,
    saved,
    problem: (op: string) => {
      problems.push(op);
    },
  };
}
// spec: DMN-1746
test("private branches meet only in a clean tested merge, even when the target advances during the check", async () => {
  using r = repository();
  const t = check();
  const repo = new Git(r.cwd, r.scratch, r.target, t.controller.signal, t.problem);
  expect(await repo.tip()).toBe(r.base);
  const id = ulid();
  const a = await repo.checkout(id, r.base, false);
  const b = await repo.checkout(ulid(), r.base, false);
  expect(a).not.toBe(b);
  expect(await repo.checkout(id, r.base, true)).toBe(a);
  const queue = commit(a, "queue", "queue");
  const panel = commit(b, "panel", "panel");
  expect(await repo.head(a, r.base)).toBe(queue);
  writeFileSync(join(r.cwd, "private"), "never included");
  const checks: string[] = [];
  const run = repo.check.bind(repo);
  repo.check = async (hash) => {
    checks.push(hash);
    if (checks.length === 1) {
      commit(r.cwd, "external", "someone else's edit");
      r.advance();
    }
    return run(hash);
  };
  const outcome = await publish(repo, [queue, panel], t.claim);
  expect(outcome.kind).toBe("confirmed");
  expect(checks).toHaveLength(2);
  expect(t.saved).toHaveLength(1);
  expect(checks[1]).toBe(await repo.tip());
  expect(git(r.target.destination, "ls-tree", "--name-only", "HEAD")).toBe("base\nexternal\npanel\nqueue");
  expect(git(r.cwd, "status", "--short")).toBe("?? private");
  expect(git(r.cwd, "worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(3);
  expect(t.problems).toEqual([]);
}, 45000);
// spec: DMN-1746
test("the expected head is enforced by the remote and an already accepted change is never lost", async () => {
  using r = repository();
  const t = check();
  const repo = new Git(r.cwd, r.scratch, r.target, t.controller.signal, t.problem);
  const a = await repo.checkout(ulid(), r.base, false);
  const patch = commit(a, "queue", "queue");
  const other = commit(r.cwd, "external", "work");
  const record = (tested: Tested) => {
    t.claim.record(tested);
    r.advance();
  };
  expect((await publish(repo, [patch], { ...t.claim, record })).kind).toBe("unconfirmed");
  expect(t.problems).toEqual(["push"]);
  expect(await repo.tip()).toBe(other);
}, 45000);
// spec: DMN-1746
test("a missing or dirty checkout, conflicts and failed checks cannot be published", async () => {
  using r = repository();
  const t = check();
  const repo = new Git(
    r.cwd,
    r.scratch,
    { ...r.target, check: ["git", "rev-parse", "--verify", "missing-test-ref"] },
    t.controller.signal,
    t.problem,
  );
  await expect(repo.checkout(ulid(), r.base, true)).rejects.toThrow();
  const id = ulid();
  const a = await repo.checkout(id, r.base, false);
  await expect(repo.checkout(id, r.base, false)).rejects.toThrow();
  const patch = commit(a, "base", "writer");
  writeFileSync(join(a, "base"), "dirty");
  await expect(repo.head(a, r.base)).rejects.toThrow();
  expect(await publish(repo, [patch], t.claim)).toEqual({ kind: "failed", reason: "checks" });
  const other = commit(r.cwd, "base", "external");
  r.advance();
  expect(await publish(repo, [patch], t.claim)).toEqual({ kind: "failed", reason: "conflict" });
  expect(t.saved).toEqual([]);
  expect(await repo.tip()).toBe(other);
  t.controller.abort();
  await expect(repo.tip()).rejects.toThrow();
}, 45000);
