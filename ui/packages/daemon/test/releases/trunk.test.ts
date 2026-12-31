// The daemon's own repository of its trunk, on real git repositories of this machine's files: where the head is, the
// program of a commit, and a git that does not answer.

import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gitTrunk, git as run } from "../../src/releases/trunk.ts";
import { clone, commit, git, push, type Trunk, trunk } from "./repo.ts";

const made: Trunk[] = [];
afterEach(() => {
  for (const { dir } of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fresh() {
  const one = trunk("// one");
  made.push(one);
  const dataDir = join(one.dir, "data");
  mkdirSync(dataDir);
  return { ...one, dataDir, repository: gitTrunk(dataDir, { url: one.url, ref: "main" }) };
}

// spec: DMN-2137
test("the head is fetched into a repository of the daemon's own, and followed when the trunk moves", async () => {
  const { checkout, dataDir, repository, dir, url } = fresh();
  const first = git(checkout, "rev-parse", "HEAD");
  expect(await repository.head()).toEqual({ kind: "head", commit: first });
  expect(readdirSync(join(dataDir, "releases"))).toEqual(["trunk.git"]);
  expect(await repository.subject(first)).toBe("the first omfp");

  const other = clone({ dir, url }, "other");
  const second = commit(other, { "ui/packages/daemon/src/main.ts": "// two" }, "the second omfp\n\nwith a body");
  push(other);
  expect(await repository.head()).toEqual({ kind: "head", commit: second });
  expect(await repository.subject(second)).toBe("the second omfp");
  // Asked twice, it says the same and fetches nothing new.
  expect(await repository.head()).toEqual({ kind: "head", commit: second });
});

// spec: DMN-2137
test("a commit's program is written out, and nothing else of the commit", async () => {
  const { checkout, repository, dir } = fresh();
  const head = commit(
    checkout,
    { "README.md": "not the program", "android/app.gradle": "not the program", "docs/specs/x.md": "not the program" },
    "more than the program",
  );
  push(checkout);
  expect(await repository.head()).toEqual({ kind: "head", commit: head });
  const folder = join(dir, "out");
  await repository.checkout(head, folder);
  expect(readdirSync(folder).sort()).toEqual(["docs", "ui"]);
  expect(readdirSync(join(folder, "docs"))).toEqual(["brand"]);
  expect(readFileSync(join(folder, "ui/packages/daemon/src/main.ts"), "utf8")).toBe("// one");
  expect(existsSync(`${folder}.index`)).toBe(false);
  expect(existsSync(join(folder, ".git"))).toBe(false);
  // The user's checkout was not touched: the daemon keeps a repository of its own.
  expect(git(checkout, "status", "--porcelain")).toBe("");
});

// spec: DMN-2138
test("a trunk that is gone, has no such branch or holds no omfp is said in words", async () => {
  const { dataDir, dir, url, repository, checkout } = fresh();
  const gone = await gitTrunk(dataDir, { url: join(dir, "gone.git"), ref: "main" }).head();
  expect(gone.kind).toBe("unreachable");
  expect(gone.kind === "unreachable" ? gone.detail : "").toContain("gone.git");
  expect((await gitTrunk(dataDir, { url, ref: "release" }).head()).kind).toBe("unreachable");

  git(checkout, "rm", "--quiet", "-r", "ui");
  const empty = commit(checkout, {}, "no omfp any more");
  push(checkout);
  expect(await repository.head()).toEqual({ kind: "head", commit: empty });
  await expect(repository.checkout(empty, join(dir, "out"))).rejects.toThrow(
    `The program of ${empty.slice(0, 8)} could not be taken out of the trunk's repository:`,
  );
  expect(existsSync(`${join(dir, "out")}.index`)).toBe(false);
});

// spec: DMN-2138
test("a git that does not answer is ended, and one that is missing is said so", async () => {
  const { dir } = fresh();
  const bin = join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "git"), "#!/bin/sh\nexec sleep 600\n");
  chmodSync(join(bin, "git"), 0o755);
  const path = process.env.PATH;
  try {
    process.env.PATH = `${bin}:${path}`;
    expect(await run(["status"], 100)).toEqual({ code: 124, out: "", err: "git did not finish within 0.1 s" });
    process.env.PATH = join(dir, "nowhere");
    expect(await run(["status"], 100)).toMatchObject({ code: 127, err: expect.stringContaining("not installed") });
  } finally {
    process.env.PATH = path;
  }
});
