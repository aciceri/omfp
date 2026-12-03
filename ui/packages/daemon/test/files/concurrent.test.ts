// Concurrent writes of one file (DMN-090): two clients creating it, or replacing the same version of it, at the same
// time, by the same path or through a link to it: one write wins, the other is `conflict`; no content is lost.

import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha1, writeFile } from "../../src/features/files/files.ts";
import { RpcFailure } from "../../src/rpc.ts";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function folder(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "omfp-files-")));
  dirs.push(dir);
  return dir;
}

/** The outcome of each write: the content it wrote, or the code it failed with. */
async function outcomes(writes: [string, Promise<unknown>][]): Promise<string[]> {
  const settled = await Promise.allSettled(writes.map(([, write]) => write));
  return settled
    .map((result, at) =>
      result.status === "fulfilled"
        ? `ok ${writes[at]?.[0]}`
        : result.reason instanceof RpcFailure
          ? result.reason.code
          : String(result.reason),
    )
    .sort();
}

// spec: DMN-090
test("two concurrent creates of one file: one is written, the other is conflict", async () => {
  const dir = folder();
  const results = await outcomes([
    ["a", writeFile(dir, "new.txt", "a", undefined)],
    ["b", writeFile(dir, "new.txt", "b", undefined)],
  ]);
  expect(results[0]).toBe("conflict");
  expect(results[1]).toMatch(/^ok [ab]$/);
  expect(readFileSync(join(dir, "new.txt"), "utf8")).toBe(results[1]?.slice(3) ?? "");
  // No temporary file is left behind.
  expect(readdirSync(dir)).toEqual(["new.txt"]);
});

// spec: DMN-090
test("two concurrent saves over the same version: one is written, the other is conflict", async () => {
  const dir = folder();
  writeFileSync(join(dir, "notes.txt"), "base");
  const base = sha1("base");
  const results = await outcomes([
    ["a", writeFile(dir, "notes.txt", "a", base)],
    ["b", writeFile(dir, "notes.txt", "b", base)],
  ]);
  expect(results[0]).toBe("conflict");
  expect(readFileSync(join(dir, "notes.txt"), "utf8")).toBe(results[1]?.slice(3) ?? "");
  expect(readdirSync(dir)).toEqual(["notes.txt"]);
});

// spec: DMN-090
test("concurrent saves of one file by its path and through a link: one is written, the other is conflict", async () => {
  const dir = folder();
  writeFileSync(join(dir, "real.txt"), "base");
  symlinkSync("real.txt", join(dir, "alias.txt"));
  const base = sha1("base");
  const results = await outcomes([
    ["a", writeFile(dir, "real.txt", "a", base)],
    ["b", writeFile(dir, "alias.txt", "b", base)],
  ]);
  expect(results[0]).toBe("conflict");
  expect(readFileSync(join(dir, "real.txt"), "utf8")).toBe(results[1]?.slice(3) ?? "");
});

// spec: DMN-090
test("concurrent creates of one file by its path and through a dangling link: one is written, the other is conflict", async () => {
  const dir = folder();
  symlinkSync("new.txt", join(dir, "alias.txt"));
  const results = await outcomes([
    ["a", writeFile(dir, "new.txt", "a", undefined)],
    ["b", writeFile(dir, "alias.txt", "b", undefined)],
  ]);
  expect(results[0]).toBe("conflict");
  expect(readFileSync(join(dir, "new.txt"), "utf8")).toBe(results[1]?.slice(3) ?? "");
  expect(readdirSync(dir).sort()).toEqual(["alias.txt", "new.txt"]);
});
