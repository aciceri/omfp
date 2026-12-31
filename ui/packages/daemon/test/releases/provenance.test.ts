// Where a release comes from: what a checkout is measured as against its trunk, on real git repositories of this
// machine's files, and what a release keeps of it.

import { afterEach, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { listReleases, readRelease, releaseDir } from "../../src/releases/store.ts";
import { commitOf, measure, words } from "../../src/releases/trunk.ts";
import { clone, commit, git, program, push, type Trunk, trunk, write } from "./repo.ts";
import { ID } from "./support.ts";

const made: Trunk[] = [];
afterEach(() => {
  for (const { dir } of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fresh(): Trunk & { readonly at: { readonly url: string; readonly ref: string } } {
  const one = trunk();
  made.push(one);
  return { ...one, at: { url: one.url, ref: "main" } };
}

// spec: DMN-2134
test("a clean checkout on the trunk's head, or on a commit the trunk has passed, is landed", async () => {
  const { checkout, at, dir, url } = fresh();
  const first = git(checkout, "rev-parse", "HEAD");
  expect(await measure(checkout, at)).toEqual({ kind: "landed", commit: first });

  // Somebody else lands a second commit; this checkout has never seen it.
  const other = clone({ dir, url }, "other");
  commit(other, { "ui/packages/daemon/src/main.ts": "// two" }, "two");
  push(other);
  expect(await measure(checkout, at)).toEqual({ kind: "landed", commit: first });
});

// spec: DMN-2134
test("a commit the trunk does not contain is unlanded, with both commits named", async () => {
  const { checkout, at } = fresh();
  const head = git(checkout, "rev-parse", "HEAD");
  const mine = commit(checkout, { "ui/packages/daemon/src/main.ts": "// mine" }, "mine");
  expect(await measure(checkout, at)).toEqual({ kind: "unlanded", commit: mine, head });
  push(checkout);
  expect(await measure(checkout, at)).toEqual({ kind: "landed", commit: mine });
});

// spec: DMN-2134
test("files a release would copy and no commit holds are named, whether edited, new or ignored", async () => {
  const { checkout, at } = fresh();
  write(checkout, { "ui/packages/daemon/src/main.ts": "// edited" });
  expect(await measure(checkout, at)).toEqual({
    kind: "edited",
    files: [" M ui/packages/daemon/src/main.ts"],
    more: 0,
  });
  git(checkout, "checkout", "--quiet", "--", ".");

  write(checkout, { "ui/packages/daemon/src/new.ts": "", "docs/brand/new.svg": "" });
  expect(await measure(checkout, at)).toMatchObject({
    kind: "edited",
    files: ["?? docs/brand/new.svg", "?? ui/packages/daemon/src/new.ts"],
  });
  rmSync(join(checkout, "ui/packages/daemon/src/new.ts"));
  rmSync(join(checkout, "docs/brand/new.svg"));

  commit(checkout, { ".gitignore": "*.generated.ts\nnode_modules/\n" }, "ignore");
  push(checkout);
  write(checkout, { "ui/packages/daemon/src/made.generated.ts": "" });
  expect(await measure(checkout, at)).toMatchObject({
    kind: "edited",
    files: ["!! ui/packages/daemon/src/made.generated.ts"],
  });
});

// spec: DMN-2134
test("what a release never copies, and what lies outside the program, does not count as edited", async () => {
  const { checkout, at } = fresh();
  commit(checkout, { ".gitignore": "node_modules/\ndist/\n" }, "ignore");
  push(checkout);
  write(checkout, {
    "ui/node_modules/left-pad/index.js": "",
    "ui/packages/app/dist/index.html": "",
    "ui/packages/daemon/test/new.test.ts": "",
    "ui/packages/daemon/.cache": "",
    "README.md": "outside the program",
    "android/app.gradle": "outside the program",
  });
  expect(await measure(checkout, at)).toEqual({ kind: "landed", commit: git(checkout, "rev-parse", "HEAD") });
});

// spec: DMN-2134
test("more edited files than a message can hold are counted", async () => {
  const { checkout, at } = fresh();
  const files: Record<string, string> = {};
  for (let n = 0; n < 14; n++) files[`ui/packages/daemon/src/new-${String(n).padStart(2, "0")}.ts`] = "";
  write(checkout, files);
  const found = await measure(checkout, at);
  expect(found).toMatchObject({ kind: "edited", more: 4 });
  expect(found.kind === "edited" ? found.files.length : 0).toBe(10);
});

// spec: DMN-2134
test("a folder that is no checkout of the program has nothing to measure", async () => {
  const { dir, at } = fresh();
  const plain = join(dir, "plain");
  write(plain, program());
  expect(await commitOf(plain)).toBeNull();
  expect(await measure(plain, at)).toEqual({ kind: "no-checkout" });

  // A copy of the program inside another project's checkout: that project's commit says nothing of it.
  const outer = join(dir, "outer");
  mkdirSync(outer);
  git(outer, "init", "--quiet", "--initial-branch=main");
  commit(outer, { "notes.txt": "another project", ".gitignore": "copy/\n" }, "another project");
  write(join(outer, "copy"), program());
  expect(await measure(join(outer, "copy"), at)).toEqual({ kind: "no-checkout" });
});

// spec: DMN-2134
test("a trunk that does not answer, or has no such branch, proves nothing", async () => {
  const { checkout, dir, url } = fresh();
  const gone = await measure(checkout, { url: join(dir, "gone.git"), ref: "main" });
  expect(gone.kind).toBe("unreachable");
  expect(gone.kind === "unreachable" ? gone.detail : "").toContain("gone.git");
  expect(await measure(checkout, { url, ref: "release" })).toEqual({
    kind: "unreachable",
    detail: "It has no branch release.",
  });
});

// spec: DMN-2134
test("git's words are repeated without a password", () => {
  const at = { url: "https://someone:hunter2@example.com/omfp.git", ref: "main" };
  const said = `fatal: unable to access 'https://someone:hunter2@example.com/omfp.git/': Could not resolve host\n`;
  expect(words(said, at)).toBe("fatal: unable to access 'https://example.com/omfp.git/': Could not resolve host");
  expect(words("remote: https://x-access-token:abc@github.com/a/b.git denied", at)).not.toContain("abc");
  expect(words("x".repeat(5_000), at)).toHaveLength(600);
});

// spec: DMN-2135
test("a release says where it came from, and one that does not say it, or says it wrongly, still reads", () => {
  const { dir } = fresh();
  const dataDir = join(dir, "data");
  const release = (n: number, source?: unknown) => {
    mkdirSync(releaseDir(dataDir, ID(n)), { recursive: true });
    const value = { id: ID(n), title: `r${n}`, createdAt: "2026-12-25T00:00:00.000Z", base: "b", logic: "l", source };
    writeFileSync(join(releaseDir(dataDir, ID(n)), "release.json"), JSON.stringify(value));
  };
  const commitId = "0123456789abcdef0123456789abcdef01234567";
  release(1, { commit: commitId, landed: true });
  release(2, { commit: commitId, landed: false });
  release(3, { commit: null, landed: false });
  release(4);
  release(5, { commit: "0123abc", landed: true });
  release(6, { commit: null, landed: true });
  release(7, "main");
  expect(readRelease(dataDir, ID(1))?.source).toEqual({ commit: commitId, landed: true });
  expect(readRelease(dataDir, ID(2))?.source).toEqual({ commit: commitId, landed: false });
  expect(readRelease(dataDir, ID(3))?.source).toEqual({ commit: null, landed: false });
  for (const n of [4, 5, 6, 7]) {
    const read = readRelease(dataDir, ID(n));
    expect(read).toMatchObject({ id: ID(n), title: `r${n}` });
    expect(read !== undefined && "source" in read).toBe(false);
  }
  expect(listReleases(dataDir)).toHaveLength(7);
});
