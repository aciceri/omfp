// The files methods do bounded work (D-24): `find_file` keeps the best 50 while it reads the listing and checks only
// those on disk (a deleted tracked file gives its place to the next one), `fs.complete` the first 200 directories by
// name, a `HEAD` blob is streamed (hashed whole, its text kept only within the cap), and a thread's named files come
// from its latest tool runs only.

import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emptyThreadState, type ThreadState } from "@omfp/core";
import { gitProvider } from "../../../flavor/src/git.ts";
import { complete, MAX_ENTRIES } from "../../src/features/files/complete.ts";
import { readFile, sha1, TEXT_CAP } from "../../src/features/files/files.ts";
import { findFile, MAX_CANDIDATES, NAMED_SCAN, namedFiles } from "../../src/features/files/find.ts";
import { WorkspaceTreeCache } from "../../src/features/files/trees.ts";
import { baseFile } from "../../src/workspace/vcs.ts";
import { CHECK_CONCURRENCY, checkAll, TopN } from "../../src/features/files/select.ts";
import { repository } from "./support.ts";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function folder(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "omfp-bounded-")));
  dirs.push(dir);
  return dir;
}

test("TopN keeps the smallest items in order, equal ones in arrival order", () => {
  const top = new TopN<[number, string]>(3, (a, b) => a[0] - b[0]);
  for (const item of [5, 1, 4, 1, 3, 9, 0].map((n, at) => [n, `#${at}`] as [number, string])) top.offer(item);
  expect(top.items).toEqual([
    [0, "#6"],
    [1, "#1"],
    [1, "#3"],
  ]);
  expect(top.offered).toBe(7);
  // Full, an item under the last kept one but not under the others still takes the last one's place.
  const full = new TopN<number>(3, (a, b) => a - b);
  for (const n of [1, 2, 5, 3]) full.offer(n);
  expect(full.items).toEqual([1, 2, 3]);
});

test("checkAll checks each item once, at most CHECK_CONCURRENCY at a time, its results in the items' order", async () => {
  const items = Array.from({ length: 3 * CHECK_CONCURRENCY + 5 }, (_, n) => n);
  const checked = new Set<number>();
  let running = 0;
  let most = 0;
  const results = await checkAll(items, async (item) => {
    // A check past the end or of an item already checked fails the run at once (no hang until a timeout).
    if (item === undefined || checked.has(item)) throw new Error(`unexpected check of ${item}`);
    checked.add(item);
    most = Math.max(most, ++running);
    // Checks end out of order (one to three turns each), so the results' order cannot come from the order they end in.
    for (let turn = 0; turn <= item % 3; turn++) await Promise.resolve();
    running--;
    return item * 2;
  });
  expect(results).toEqual(items.map((n) => n * 2));
  expect(checked.size).toBe(items.length);
  expect(most).toBe(CHECK_CONCURRENCY);
});

// spec: DMN-1462
test("find_file returns the best 50 of many matches, a deleted tracked file replaced by the next one", async () => {
  const ws = folder();
  const files: Record<string, string> = {};
  for (let n = 0; n < 60; n++) files[`src/f${String(n).padStart(2, "0")}.ts`] = "";
  repository(join(ws, "app"), files);
  // Tracked, listed by git, gone from the working tree: never a candidate.
  rmSync(join(ws, "app", "src", "f00.ts"));
  const cache = new WorkspaceTreeCache(() => [gitProvider]);
  const found = await findFile(ws, "", new Set(), true, cache);
  expect(found.truncated).toBe(true);
  expect(found.candidates).toHaveLength(MAX_CANDIDATES);
  expect(found.candidates[0]?.path).toBe("app/src/f01.ts");
  expect(found.candidates.at(-1)?.path).toBe("app/src/f50.ts");
  // Exactly 50 left after more deletions: none is cut.
  for (let n = 1; n <= 9; n++) rmSync(join(ws, "app", "src", `f0${n}.ts`));
  const exact = await findFile(ws, "", new Set(), true, cache);
  expect([exact.candidates.length, exact.truncated]).toEqual([50, false]);
  expect(exact.candidates[0]?.path).toBe("app/src/f10.ts");
});

// spec: DMN-1464
test("fs.complete gives the first 200 directories by name, links to directories counted, files never", async () => {
  const dir = folder();
  for (let n = 0; n < MAX_ENTRIES + 50; n++) mkdirSync(join(dir, `d${String(n).padStart(3, "0")}`));
  for (let n = 0; n < 50; n++) writeFileSync(join(dir, `a-file-${n}`), "");
  symlinkSync(join(dir, "d001"), join(dir, "c-link"));
  symlinkSync(join(dir, "a-file-0"), join(dir, "b-link-to-file"));
  const entries = await complete(`${dir}/`, undefined, async (path) => path === join(dir, "d000"));
  expect(entries).toHaveLength(MAX_ENTRIES);
  expect(entries.slice(0, 3)).toEqual([
    { name: "c-link", path: join(dir, "c-link"), isVcsRoot: false },
    { name: "d000", path: join(dir, "d000"), isVcsRoot: true },
    { name: "d001", path: join(dir, "d001"), isVcsRoot: false },
  ]);
  expect(entries.at(-1)?.name).toBe("d198");
});

// spec: DMN-1461
test("a HEAD text over the cap is hashed, not shown; the raw HEAD bytes stream whole", async () => {
  const ws = folder();
  const big = `${"x".repeat(1023)}\n`.repeat(TEXT_CAP / 1024 + 1);
  repository(join(ws, "app"), { "big.txt": big });
  writeFileSync(join(ws, "app", "big.txt"), "small now\n");
  const lookup = (path: string, keep: number | undefined) => baseFile([gitProvider], path, keep);
  const file = await readFile(ws, "app/big.txt", undefined, undefined, lookup);
  expect(file.content).toBe("small now\n");
  expect(file.base).toBeUndefined();
  expect(file.baseHash).toBe(sha1(big));
  const snapshot = await lookup(join(ws, "app/big.txt"), 512);
  expect(snapshot?.data?.hash).toBe(sha1(big));
  expect(snapshot?.data?.start.length).toBe(512);
  const streamed = await new Response(snapshot?.blob?.()).text();
  expect(streamed.length).toBe(big.length);
});

// spec: DMN-1461
test("one line over the cap is cut at its last whole character, never inside one", async () => {
  const ws = folder();
  // Two-byte characters: the cap ends right after a whole one (all kept); shifted by one byte, inside one (dropped).
  writeFileSync(join(ws, "even.txt"), "é".repeat(TEXT_CAP / 2 + 1));
  writeFileSync(join(ws, "odd.txt"), `x${"é".repeat(TEXT_CAP / 2 + 1)}`);
  // A four-byte character crossing the cap is dropped whole.
  writeFileSync(join(ws, "wide.txt"), `${"x".repeat(TEXT_CAP - 2)}😀tail`);
  const even = await readFile(ws, "even.txt", undefined, undefined);
  expect([even.truncated, even.content]).toEqual([true, "é".repeat(TEXT_CAP / 2)]);
  const odd = await readFile(ws, "odd.txt", undefined, undefined);
  expect([odd.truncated, odd.content]).toEqual([true, `x${"é".repeat(TEXT_CAP / 2 - 1)}`]);
  const wide = await readFile(ws, "wide.txt", undefined, undefined);
  expect([wide.truncated, wide.content]).toEqual([true, "x".repeat(TEXT_CAP - 2)]);
});

// spec: DMN-960
test("a thread's named files come from its latest tool runs only", () => {
  const base = emptyThreadState();
  const run = (path: string) =>
    ({
      tool_call_id: path,
      tool_name: "read",
      args: { path },
      result: null,
    }) as unknown as ThreadState["tools"][number];
  const tools = Array.from({ length: NAMED_SCAN + 1 }, (_, at) => run(`f${at}.ts`));
  const named = namedFiles({ ...base, tools });
  expect(named.has("f0.ts")).toBe(false);
  expect(named.has(`f${NAMED_SCAN}.ts`)).toBe(true);
  expect(named.size).toBe(NAMED_SCAN);
});
