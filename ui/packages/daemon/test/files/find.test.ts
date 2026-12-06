// `workspaces.find_file`'s ranking of the files a thread's tool cards name (DMN-960): the names read from a thread's
// state (tool runs and transcript tool calls/results), and their effect on the order of equal matches.

import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { emptyThreadState, type ThreadState } from "@omfp/core";
import { gitProvider } from "../../../flavor/src/git.ts";
import { findFile, namedFiles } from "../../src/features/files/find.ts";
import { TREE_CACHE_MS, WorkspaceTreeCache } from "../../src/features/files/trees.ts";
import { repository, writeFiles } from "./support.ts";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function state(): ThreadState {
  const base = emptyThreadState();
  const run = (tool_name: string, args: unknown, details?: unknown) =>
    ({
      tool_call_id: tool_name,
      tool_name,
      args,
      result: details === undefined ? null : { details },
    }) as ThreadState["tools"][number];
  return {
    ...base,
    tools: [
      run("read", { path: "app/src/b.ts:10-20" }),
      run("read", { path: "skill://x" }),
      run("edit", { input: "[notes/c.md#AB12]\nPUT 1.=1:\n+x" }),
      run("grep", { pattern: "x" }, { fileMatches: [{ path: "/abs/g.ts" }] }),
    ],
    transcript: [
      {
        message_id: "1",
        message: {
          role: "assistant",
          content: [{ type: "toolCall", id: "t", name: "write", arguments: { path: "w.ts" } }],
        },
      },
      { message_id: null, message: { role: "toolResult", toolName: "find", details: { files: ["f.ts"] } } },
    ] as unknown as ThreadState["transcript"],
  };
}

// spec: DMN-960
test("the files a thread's tool cards name come from its runs and its transcript", () => {
  expect([...namedFiles(state())].sort()).toEqual(["/abs/g.ts", "app/src/b.ts", "f.ts", "notes/c.md", "w.ts"]);
});

// spec: DMN-1462
test("a workspace inside a tree searches only its portion of Git's inventory", async () => {
  const tree = realpathSync(mkdtempSync(join(tmpdir(), "omfp-find-")));
  dirs.push(tree);
  repository(tree, { "area/src/file.ts": "", "elsewhere.txt": "", ".gitignore": "*.log\n" });
  writeFiles(tree, { "area/src/ignored.log": "" });
  const cache = new WorkspaceTreeCache(() => [gitProvider]);
  const found = await findFile(join(tree, "area"), "area/src/file.ts", new Set(), false, cache);
  expect(found.candidates).toEqual([{ path: "src/file.ts", root: basename(tree), match: "exact", mentioned: false }]);
  const all = await findFile(join(tree, "area"), "", new Set(), true, cache);
  expect(all.candidates.map(({ path }) => path)).toEqual(["src/file.ts"]);
});

// spec: DMN-1462
test("file lookup reuses discovery but lists the current tracked and untracked files", async () => {
  const tree = realpathSync(mkdtempSync(join(tmpdir(), "omfp-find-")));
  dirs.push(tree);
  repository(tree, { "tracked.txt": "" });
  let now = 0;
  const cache = new WorkspaceTreeCache(
    () => [gitProvider],
    () => now,
  );
  const discovery = cache.get(tree);
  expect(cache.get(tree)).toBe(discovery);
  expect((await findFile(tree, "fresh.txt", new Set(), false, cache)).candidates).toEqual([]);

  writeFiles(tree, { "fresh.txt": "new untracked file" });
  repository(join(tree, "area/project"), { "src/deep.txt": "" });
  expect(cache.get(tree)).toBe(discovery);
  expect((await findFile(tree, "fresh.txt", new Set(), false, cache)).candidates.map(({ path }) => path)).toEqual([
    "fresh.txt",
  ]);

  now += TREE_CACHE_MS;
  expect(cache.get(tree)).not.toBe(discovery);
  expect((await findFile(tree, "src/deep.txt", new Set(), false, cache)).candidates).toEqual([
    { path: "area/project/src/deep.txt", root: "project", match: "exact", mentioned: false },
  ]);
});

// spec: DMN-960
test("named files rank first among equal matches, absolute names inside the folder included", async () => {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "omfp-find-")));
  dirs.push(folder);
  repository(join(folder, "app"), { "x/main.ts": "", "y/main.ts": "" });
  writeFiles(folder, { "notes/main.ts": "" });
  const cache = new WorkspaceTreeCache(() => [gitProvider]);
  const plain = await findFile(folder, "main.ts", new Set(), false, cache);
  expect(plain.candidates.map(({ path }) => path)).toEqual(["notes/main.ts", "app/x/main.ts", "app/y/main.ts"]);
  const named = await findFile(folder, "main.ts", new Set([`${folder}/notes/main.ts`, "y/main.ts"]), false, cache);
  expect(named.candidates.map(({ path, mentioned }) => [path, mentioned])).toEqual([
    ["notes/main.ts", true],
    ["app/y/main.ts", true],
    ["app/x/main.ts", false],
  ]);
});
