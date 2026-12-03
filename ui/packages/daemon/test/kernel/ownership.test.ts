// The data directory is the owner's only (DMN-936): claiming it creates it `0700`, or tightens one that exists.

import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claimDataDir } from "../../src/kernel/ownership.ts";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const mode = (dir: string) => statSync(dir).mode & 0o777;

// spec: DMN-936
test("claiming a data directory makes it owner-only, new or existing", () => {
  const parent = mkdtempSync(join(tmpdir(), "omfp-ownership-"));
  dirs.push(parent);
  const fresh = join(parent, "fresh", "data");
  claimDataDir(fresh).release();
  expect(mode(fresh)).toBe(0o700);

  const open = join(parent, "open");
  mkdirSync(open, { mode: 0o755 });
  claimDataDir(open).release();
  expect(mode(open)).toBe(0o700);
});
