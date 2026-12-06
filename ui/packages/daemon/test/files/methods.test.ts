// The files methods against a real daemon (port 0, a temporary directory with git repositories):
// `workspaces.read_file`, `workspaces.write_file`, `workspaces.find_file` and `fs.complete`.

import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { FileCandidates, FileContent, FileWritten, PathCompletions, WorkspaceList } from "@omfp/protocol";
import { sha1, TEXT_CAP } from "../../src/features/files/files.ts";
import type { RawSocket } from "../kernel/support.ts";
import { removeDir, type TestDaemon } from "../kernel/support.ts";
import { git, gitTestDaemon, hello, repository, writeFiles } from "./support.ts";

const running: TestDaemon[] = [];
const sockets: RawSocket[] = [];

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.close();
  for (const test of running.splice(0)) {
    await test.stop();
    removeDir(test);
  }
});

interface Setup {
  test: TestDaemon;
  /** The workspace folder `alpha`. */
  folder: string;
  workspaceId: string;
  call<T>(method: string, params: Record<string, unknown>): Promise<T>;
  /** The error of a call that must fail, as `code: message`. */
  failure(method: string, params: Record<string, unknown>): Promise<string>;
}

/** A daemon whose workspace `alpha` holds the git repository `app` and the plain folder `notes`. */
async function setup(): Promise<Setup> {
  const test = await gitTestDaemon();
  running.push(test);
  const folder = test.workspaces[0] ?? "";
  repository(join(folder, "app"), { "src/main.ts": "export const a = 1;\n", "README.md": "# app\n" });
  writeFiles(folder, { "notes/todo.md": "- one\n", "top.txt": "top\n" });
  const { socket } = await hello(test.daemon);
  sockets.push(socket);
  const send = async (method: string, params: Record<string, unknown>) => socket.request(method, params);
  const listed = await send("workspaces.list", {});
  const workspaces = (listed.ok ? (listed.result as WorkspaceList).workspaces : []) ?? [];
  const workspaceId = workspaces.find((workspace) => workspace.name === "alpha")?.id ?? "";
  return {
    test,
    folder,
    workspaceId,
    async call<T>(method: string, params: Record<string, unknown>) {
      const response = await send(method, { workspaceId, ...params });
      if (!response.ok) throw new Error(`${response.error.code}: ${response.error.message}`);
      return response.result as T;
    },
    async failure(method, params) {
      const response = await send(method, { workspaceId, ...params });
      if (response.ok) throw new Error(`${method} succeeded: ${JSON.stringify(response.result)}`);
      return `${response.error.code}: ${response.error.message}`;
    },
  };
}

// spec: DMN-1461
test("read_file answers text with its hash, repository and HEAD side; unchanged while the hashes hold", async () => {
  const { folder, call } = await setup();
  writeFileSync(join(folder, "app/src/main.ts"), "export const a = 2;\n");
  const file = await call<FileContent>("workspaces.read_file", { path: "app/src/main.ts" });
  expect(file).toEqual({
    path: "app/src/main.ts",
    kind: "text",
    size: 20,
    hash: sha1("export const a = 2;\n"),
    content: "export const a = 2;\n",
    root: "app",
    base: "export const a = 1;\n",
    baseHash: sha1("export const a = 1;\n"),
  });
  const same = await call<FileContent>("workspaces.read_file", {
    path: "app/src/main.ts",
    knownHash: file.hash,
    knownBaseHash: file.baseHash,
  });
  expect(same).toEqual({ path: "app/src/main.ts", kind: "text", size: 20, hash: file.hash, unchanged: true });
  // A commit moves HEAD without touching the file: the known HEAD hash no longer holds.
  git(join(folder, "app"), "commit", "-qam", "second");
  const committed = await call<FileContent>("workspaces.read_file", {
    path: "app/src/main.ts",
    knownHash: file.hash,
    knownBaseHash: file.baseHash,
  });
  expect(committed.unchanged).toBeUndefined();
  expect(committed.base).toBe("export const a = 2;\n");
  // Outside every repository: no root, no HEAD side.
  expect(await call<FileContent>("workspaces.read_file", { path: "notes/todo.md" })).toEqual({
    path: "notes/todo.md",
    kind: "text",
    size: 6,
    hash: sha1("- one\n"),
    content: "- one\n",
  });
});

// spec: DMN-1461
test("read_file names the physical git root through a workspace link, including nested repositories", async () => {
  const { test, folder, call } = await setup();
  const actual = join(test.dir, "actual");
  repository(actual, { "a.txt": "outer\n" });
  repository(join(actual, "group/child"), { "b.txt": "inner\n" });
  symlinkSync(actual, join(folder, "alias"));
  expect(await call<FileContent>("workspaces.read_file", { path: "alias/a.txt" })).toMatchObject({
    root: "actual",
    base: "outer\n",
  });
  expect(await call<FileContent>("workspaces.read_file", { path: "alias/group/child/b.txt" })).toMatchObject({
    root: "child",
    base: "inner\n",
  });
  const result = await call<FileCandidates>("workspaces.find_file", { query: "a.txt" });
  expect(result.candidates).toEqual([{ root: "actual", path: "alias/a.txt", match: "exact", mentioned: false }]);
});

// spec: DMN-1461
test("read_file reads a relative path in the workspace folder only, refuses folders and the missing", async () => {
  const { failure, call } = await setup();
  expect((await call<FileContent>("workspaces.read_file", { path: "app/src/main.ts" })).path).toBe("app/src/main.ts");
  // Not looked up in the repositories the folder holds: names are find_file's.
  expect(await failure("workspaces.read_file", { path: "src/main.ts" })).toStartWith("not_found:");
  expect((await call<FileContent>("workspaces.read_file", { path: "./app/x/../README.md" })).path).toBe(
    "app/README.md",
  );
  expect(await failure("workspaces.read_file", { path: "todo.md" })).toStartWith("not_found:");
  expect(await failure("workspaces.read_file", { path: "app/src" })).toStartWith("bad_request:");
  expect(await failure("workspaces.read_file", { path: "." })).toStartWith("bad_request:");
});

// spec: DMN-1461
test("read_file tells images and binaries apart and cuts long text at a line end", async () => {
  const { folder, call } = await setup();
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]);
  const line = `${"x".repeat(1023)}\n`;
  writeFiles(folder, {
    "notes/pic.PNG": png,
    "notes/blob.bin": new Uint8Array([1, 0, 2]),
    "notes/big.txt": line.repeat(2049),
  });
  expect(await call<FileContent>("workspaces.read_file", { path: "notes/pic.PNG" })).toEqual({
    path: "notes/pic.PNG",
    kind: "image",
    mime: "image/png",
    size: 7,
    hash: sha1(png),
    content: Buffer.from(png).toString("base64"),
  });
  const binary = await call<FileContent>("workspaces.read_file", { path: "notes/blob.bin" });
  expect([binary.kind, binary.content]).toEqual(["binary", undefined]);
  const big = await call<FileContent>("workspaces.read_file", { path: "notes/big.txt" });
  expect([big.kind, big.truncated, big.content?.length, big.size]).toEqual(["text", true, TEXT_CAP, 2049 * 1024]);
});

// spec: DMN-310
// spec: DMN-1465
// spec: PRT-620
test("an absolute path outside the folder is read as it is, with the working tree holding it", async () => {
  const { test, call } = await setup();
  const elsewhere = join(test.dir, "elsewhere");
  repository(elsewhere, { "lib.ts": "old\n" });
  writeFileSync(join(elsewhere, "lib.ts"), "new\n");
  const file = await call<FileContent>("workspaces.read_file", { path: `${elsewhere}/sub/../lib.ts` });
  expect(file).toMatchObject({
    path: join(elsewhere, "lib.ts"),
    outside: true,
    content: "new\n",
    root: "elsewhere",
    base: "old\n",
  });
  writeFileSync(join(test.dir, "plain.txt"), "plain\n");
  const plain = await call<FileContent>("workspaces.read_file", { path: join(test.dir, "plain.txt") });
  expect([plain.outside, plain.root, plain.content]).toEqual([true, undefined, "plain\n"]);
  // An absolute path inside the folder is the workspace's file.
  const inside = await call<FileContent>("workspaces.read_file", { path: join(test.workspaces[0] ?? "", "top.txt") });
  expect([inside.path, inside.outside]).toEqual(["top.txt", undefined]);
});

// spec: DMN-312
// spec: PRT-196
test("a relative path leaving the folder is refused by reads, writes and strict find", async () => {
  const { failure, call } = await setup();
  for (const path of ["../beta/x", "app/../../x"]) {
    expect(await failure("workspaces.read_file", { path })).toStartWith("bad_request:");
    expect(await failure("workspaces.write_file", { path, content: "x" })).toStartWith("bad_request:");
    expect(await failure("workspaces.find_file", { query: path })).toStartWith("bad_request:");
  }
  expect(await call<FileCandidates>("workspaces.find_file", { query: "/etc/hostname" })).toEqual({
    candidates: [],
    truncated: false,
  });
});

// spec: DMN-315
test("a file the daemon's user may not read is bad_request", async () => {
  const { folder, failure } = await setup();
  writeFiles(folder, { "notes/secret.txt": "s" });
  chmodSync(join(folder, "notes/secret.txt"), 0);
  // Running as root reads anything: the check only holds for a normal user.
  if (process.getuid?.() === 0) return;
  expect(await failure("workspaces.read_file", { path: "notes/secret.txt" })).toBe(
    'bad_request: "notes/secret.txt" cannot be read: permission denied',
  );
});

// spec: DMN-090
test("write_file writes only over the expected version, keeps the mode, goes through links, creates no folder", async () => {
  const { folder, call, failure } = await setup();
  const written = await call<FileWritten>("workspaces.write_file", { path: "notes/new.md", content: "hi\n" });
  expect(written).toEqual({ path: "notes/new.md", hash: sha1("hi\n"), size: 3 });
  expect(await failure("workspaces.write_file", { path: "notes/new.md", content: "again" })).toStartWith("conflict:");
  expect(
    await failure("workspaces.write_file", { path: "notes/new.md", content: "x", expectedHash: sha1("other") }),
  ).toStartWith("conflict:");
  expect(readFileSync(join(folder, "notes/new.md"), "utf8")).toBe("hi\n");
  chmodSync(join(folder, "notes/new.md"), 0o750);
  await call("workspaces.write_file", { path: "notes/new.md", content: "two\n", expectedHash: written.hash });
  expect(readFileSync(join(folder, "notes/new.md"), "utf8")).toBe("two\n");
  expect(statSync(join(folder, "notes/new.md")).mode & 0o777).toBe(0o750);
  expect(
    await failure("workspaces.write_file", { path: "notes/gone.md", content: "x", expectedHash: written.hash }),
  ).toStartWith("conflict:");
  expect(await failure("workspaces.write_file", { path: "nope/new.md", content: "x" })).toStartWith("not_found:");
  expect(existsSync(join(folder, "nope"))).toBe(false);
  // Through a link, even a dangling one: the file it names is written, the link stays.
  symlinkSync("todo.md", join(folder, "notes/alias.md"));
  await call("workspaces.write_file", { path: "notes/alias.md", content: "- two\n", expectedHash: sha1("- one\n") });
  expect(readFileSync(join(folder, "notes/todo.md"), "utf8")).toBe("- two\n");
  symlinkSync("later.md", join(folder, "notes/dangling.md"));
  await call("workspaces.write_file", { path: "notes/dangling.md", content: "later\n" });
  expect(readFileSync(join(folder, "notes/later.md"), "utf8")).toBe("later\n");
});

// spec: DMN-313
test("write_file refuses an absolute path outside the folder before touching the disk", async () => {
  const { test, failure } = await setup();
  const target = join(test.dir, "outside", "new.txt");
  expect(await failure("workspaces.write_file", { path: target, content: "x" })).toBe(
    `bad_request: ${JSON.stringify(target)} is outside the workspace folder: it can be read, not written`,
  );
  expect(existsSync(target)).toBe(false);
});

// spec: DMN-1462
test("find_file ranks exact, suffix, basename and fuzzy matches over git and plain folders", async () => {
  const { folder, call } = await setup();
  writeFiles(folder, {
    "app/.gitignore": "dist/\n",
    "app/dist/main.ts": "x",
    "app/lib/main.ts": "y",
    "notes/deep/main.ts": "z",
  });
  const strict = await call<FileCandidates>("workspaces.find_file", { query: "main.ts" });
  expect(strict.candidates).toEqual([
    { path: "app/lib/main.ts", root: "app", match: "basename", mentioned: false },
    { path: "app/src/main.ts", root: "app", match: "basename", mentioned: false },
    { path: "notes/deep/main.ts", match: "basename", mentioned: false },
  ]);
  const exact = await call<FileCandidates>("workspaces.find_file", { query: "src/main.ts" });
  expect(exact.candidates.map(({ path, match }) => [path, match])).toEqual([
    ["app/src/main.ts", "exact"],
    ["app/lib/main.ts", "basename"],
    ["notes/deep/main.ts", "basename"],
  ]);
  const suffix = await call<FileCandidates>("workspaces.find_file", { query: "deep/main.ts" });
  expect(suffix.candidates.map(({ path, match }) => [path, match])).toEqual([
    ["notes/deep/main.ts", "suffix"],
    ["app/lib/main.ts", "basename"],
    ["app/src/main.ts", "basename"],
  ]);
  const fuzzy = await call<FileCandidates>("workspaces.find_file", { query: "A P R e", fuzzy: true });
  expect(fuzzy.candidates.map(({ path, match }) => [path, match])).toEqual([
    ["app/.gitignore", "fuzzy"],
    ["app/README.md", "fuzzy"],
  ]);
  const all = await call<FileCandidates>("workspaces.find_file", { query: "", fuzzy: true });
  expect(all.candidates.map(({ path }) => path).sort()).toEqual(
    [
      "app/.gitignore",
      "app/README.md",
      "app/lib/main.ts",
      "app/src/main.ts",
      "notes/deep/main.ts",
      "notes/todo.md",
      "top.txt",
    ].sort(),
  );
});

// spec: DMN-1462
test("find_file uses the innermost tree's inventory, even under an enclosing workspace repo", async () => {
  const { folder, call } = await setup();
  repository(folder, { "group/deep/child/ignored.log": "in the outer index\n", "group/outer.txt": "outer\n" });
  // The log is already tracked in the outer tree, but never enters the child's index.
  repository(join(folder, "group/deep/child"), { ".gitignore": "*.log\n", "src/lib.ts": "tracked\n" });
  repository(join(folder, "group/deep/child/src/more/module"), { "src/inner.ts": "inner\n" });
  writeFiles(folder, { "group/deep/child/untracked.ts": "untracked\n" });
  const result = await call<FileCandidates>("workspaces.find_file", { query: "", fuzzy: true });
  const relevant = result.candidates
    .filter(({ path }) => path.startsWith("group/"))
    .map(({ path, root }) => [path, root])
    .sort();
  expect(relevant).toEqual([
    ["group/deep/child/.gitignore", "child"],
    ["group/deep/child/src/lib.ts", "child"],
    ["group/deep/child/src/more/module/src/inner.ts", "module"],
    ["group/deep/child/untracked.ts", "child"],
    ["group/outer.txt", "alpha"],
  ]);
});

// spec: DMN-1466
test("git_roots discovers nested repositories and linked worktrees within its depth limit", async () => {
  const { test, folder, call } = await setup();
  repository(folder, { "workspace.txt": "root\n" });
  mkdirSync(join(folder, "group/deep"), { recursive: true });
  git(join(folder, "app"), "worktree", "add", "-qb", "feature", join(folder, "group/deep/worktree"));
  repository(join(folder, "group/sub/nested"), { x: "nested\n" });
  repository(join(folder, "a/b/c/d/e/f"), { x: "at the limit\n" });
  repository(join(folder, "a/b/c/d/e/f/g"), { x: "too deep\n" });
  repository(join(test.dir, "external/group/project"), { x: "linked\n" });
  symlinkSync(join(test.dir, "external"), join(folder, "alias"));
  symlinkSync(join(test.dir, "external"), join(folder, "group", "deeper-alias"));
  expect(await call<{ paths: string[] }>("workspace.call", { method: "git.roots" })).toEqual({
    paths: [".", "a/b/c/d/e/f", "alias/group/project", "app", "group/deep/worktree", "group/sub/nested"],
  });
});

// spec: DMN-1464
test("fs.complete lists child directories, marking git roots, hidden ones only when asked", async () => {
  const { folder, call } = await setup();
  mkdirSync(join(folder, ".hidden2"));
  const children = await call<PathCompletions>("fs.complete", { path: `${folder}/` });
  expect(children.entries).toEqual([
    { name: "app", path: join(folder, "app"), isVcsRoot: true },
    { name: "linked", path: join(folder, "linked"), isVcsRoot: false },
    { name: "notes", path: join(folder, "notes"), isVcsRoot: false },
    { name: "src", path: join(folder, "src"), isVcsRoot: false },
  ]);
  const prefixed = await call<PathCompletions>("fs.complete", { path: `${folder}/n` });
  expect(prefixed.entries.map(({ name }) => name)).toEqual(["notes"]);
  const hidden = await call<PathCompletions>("fs.complete", { path: `${folder}/.h` });
  expect(hidden.entries.map(({ name }) => name)).toEqual([".hidden", ".hidden2"]);
  expect((await call<PathCompletions>("fs.complete", { path: "relative/" })).entries).toEqual([]);
});
