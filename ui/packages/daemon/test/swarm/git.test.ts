/** Exercise worktrees, private object exchange and conditional pushes against real Git (DMN-1746, DMN-1759). */
import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Commit, type Tested } from "@omfp/protocol";
import { ulid } from "../../src/kernel/ids.ts";
import { Git, Staging } from "../../src/swarm/git.ts";
import { publish } from "../../src/swarm/publish.ts";
import { execute } from "../../src/swarm/run-command.ts";
import { within } from "../kernel/support.ts";
import { commit, git, repository } from "./repository.ts";

const checkFixture = [process.execPath, join(import.meta.dir, "../fixtures/native-pipe.ts")];

// spec: DMN-1791
test("a check cannot leave a helper to edit the worktree after its command exits", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "omfp-check-"));
  try {
    const command = [...checkFixture, "check"];
    expect(await execute(cwd, AbortSignal.timeout(8000), command, "checks")).toEqual({ exit: 0, text: "" });
    expect(existsSync(join(cwd, "outlived-session"))).toBe(false);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}, 15000);

// spec: DMN-1791
test("the leader's success is insufficient when a detached helper still holds the output pipe", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "omfp-drain-"));
  const finished = Promise.withResolvers<void>();
  const watcher = watch(cwd, () => {
    if (existsSync(join(cwd, "outlived-session"))) finished.resolve();
  });
  try {
    const command = [...checkFixture, "detached"];
    const result = await execute(cwd, AbortSignal.timeout(8000), command, "checks").catch((error: unknown) => error);
    // Outside the group, the fixture exits on its own. Wait for it before removing its directory.
    await within("the detached helper to finish", finished.promise, () => "", 8000);
    expect(result).toMatchObject({
      code: "conflict",
      details: { operation: "checks", reason: "output timeout", exit: 0 },
    });
  } finally {
    watcher.close();
    rmSync(cwd, { recursive: true, force: true });
  }
}, 20000);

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

// spec: DMN-1759
test("private staging transfers exact commits and never moves a branch or overwrites a different object", async () => {
  using a = repository();
  using b = repository();
  const staging = join(a.root, "exchange.git");
  git(a.root, "init", "--bare", "--initial-branch=main", staging);
  const controller = new AbortController();
  const use = () => {};
  const work = new Staging(a.cwd, a.scratch, controller.signal, use, staging);
  const home = new Staging(b.cwd, b.scratch, controller.signal, use, staging);
  const first = commit(a.cwd, "fix", "first patch");
  await work.share(a.base, a.base);
  await work.share(a.base, first);
  await work.share(a.base, first);
  await home.receive(a.base, a.base);
  git(b.cwd, "symbolic-ref", `refs/omfp/exchange/${first}`, "refs/heads/main");
  await home.receive(a.base, first);
  expect(git(b.cwd, "show", `${first}:fix`)).toBe("first patch");
  expect(git(b.cwd, "rev-parse", "HEAD")).toBe(b.base);
  expect(git(staging, "for-each-ref", "refs/heads/")).toBe("");
  const ref = `refs/omfp/exchange/${first}`;
  git(staging, "update-ref", ref, a.base);
  await expect(home.receive(a.base, first)).rejects.toThrow(/staging/);
  expect(git(b.cwd, "rev-parse", ref)).toBe(first);
  await expect(work.share(a.base, first)).rejects.toThrow(/push/);
  expect(git(staging, "rev-parse", ref)).toBe(a.base);
  const unrelated = commit(b.cwd, "own", "other");
  await expect(home.share(unrelated, a.base)).rejects.toThrow(/merge-base/);
  expect(git(staging, "for-each-ref", "refs/heads/")).toBe("");
});

// spec: DMN-1759
test("withdrawal after local staging checks prevents the outbound upload", async () => {
  using a = repository();
  const staged = commit(a.cwd, "new", "private");
  let checks = 0;
  const repo = new Staging(
    a.cwd,
    a.scratch,
    new AbortController().signal,
    () => {
      if (++checks === 2) throw new Error("The project withdrew permission");
    },
    a.target.destination,
  );
  await expect(repo.share(a.base, staged)).rejects.toThrow(/withdrew/);
  expect(git(a.target.destination, "for-each-ref", "refs/omfp/")).toBe("");
});

// spec: DMN-1780
test("a clean repair omitting an approved input cannot be sent for review", async () => {
  using r = repository();
  const t = check();
  const repo = new Git(r.cwd, r.scratch, r.target, t.controller.signal, t.problem);
  const a = await repo.checkout(ulid(), r.base, false);
  const b = await repo.checkout(ulid(), r.base, false);
  const first = commit(a, "a", "a");
  const second = commit(b, "b", "b");
  const c = await repo.checkout(ulid(), r.base, false);
  git(c, "merge", "--no-ff", "--no-edit", "--", first);
  await expect(repo.head(c, r.base, [first, second])).rejects.toThrow(/merge-base/);
  git(c, "merge", "--no-ff", "--no-edit", "--", second);
  expect(await repo.head(c, r.base, [first, second])).toBe(Commit(git(c, "rev-parse", "HEAD")));
  expect(await repo.tip()).toBe(r.base);
}, 45000);

// spec: DMN-1779
test("the test command changing the commit is an integrity failure and cannot recruit another writer", async () => {
  using r = repository();
  const t = check();
  const repo = new Git(
    r.cwd,
    r.scratch,
    { ...r.target, check: ["git", "commit", "--allow-empty", "-m", "unexpected"] },
    t.controller.signal,
    t.problem,
  );
  const dir = await repo.checkout(ulid(), r.base, false);
  const patch = commit(dir, "patch", "patch");
  await expect(publish(repo, [patch], { ...t.claim, repair: true })).rejects.toMatchObject({
    details: { operation: "checks", reason: "checked commit changed" },
  });
  expect(t.saved).toEqual([]);
  expect(await repo.tip()).toBe(r.base);
}, 45000);
