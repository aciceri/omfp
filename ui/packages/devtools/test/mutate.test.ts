/** The mutation tester: which mutants a source has, and their outcomes against real `bun test` runs. */

import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyMutant, mutants, mutate, tally } from "../src/mutate.ts";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A repository in a temporary folder whose `ui/` holds `files`; resolves to that `ui/`. */
function repositoryOf(files: Record<string, string>): string {
  const repository = mkdtempSync(join(tmpdir(), "omfp-mutate-"));
  roots.push(repository);
  const root = join(repository, "ui");
  mkdirSync(join(root, "node_modules"), { recursive: true });
  mkdirSync(join(repository, "marks"));
  for (const [file, content] of Object.entries(files)) writeFileSync(join(root, file), content);
  return root;
}

/** Two mutants: `+` of `next`, which the tests below check, and `-` of `previous`, which none does. */
const STEPS = "export const next = (n: number) => n + 1;\nexport const previous = (n: number) => n - 1;\n";

// spec: TST-137
test("invalid limits cannot give untested mutants a passing score", async () => {
  const root = repositoryOf({ "steps.ts": STEPS });
  const file = ["--file", "steps.ts", "--test", "steps.test.ts"];
  for (const [command, flag, value] of [
    ["mutate", "--jobs", "auto"],
    ["mutate", "--jobs", "1.5"],
    ["mutate", "--timeout", "Infinity"],
    ["mutate", "--timeout", "2147484"],
    ["mutate-gate", "--jobs", "0"],
    ["mutate-gate", "--jobs", "auto"],
  ] as const) {
    const path = join(import.meta.dir, "..", "src", `${command}.ts`);
    const args = command === "mutate" ? file : [];
    const run = Bun.spawnSync([process.execPath, path, ...args, flag, value], { cwd: root });
    expect(run.exitCode).toBe(2);
    expect(run.stderr.toString()).toContain(flag);
    expect(run.stdout.toString()).toBe("");
  }
  const options = { root, file: "steps.ts", tests: ["steps.test.ts"], jobs: 1, timeoutMs: 0 };
  await expect(mutate({ ...options, jobs: Number.NaN })).rejects.toThrow("--jobs");
  await expect(mutate({ ...options, timeoutMs: -1 })).rejects.toThrow("--timeout");
});

const shown = (source: string) =>
  mutants(source).map((mutant) => `${mutant.line}: ${mutant.original} → ${mutant.replacement || "(dropped)"}`);

test("operators outside comments, strings, regular expressions and types are mutated", () => {
  const source = [
    "const limit: Map<string, number> = new Map();",
    'export function f(a: number, b?: string): boolean { // a < b && "x"',
    '  if (a < 1 && b! !== "a > b") return !true;',
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the source text of a template literal
    "  return /a+b/.test(b ?? `${a + 1}`);",
    "}",
  ].join("\n");

  expect(shown(source)).toEqual([
    "3: < → <=",
    "3: && → ||",
    "3: !== → ===",
    "3: ! → (dropped)",
    "3: true → false",
    "4: ?? → &&",
    "4: + → -",
  ]);
});

test("applying a mutant replaces only its token", () => {
  const source = "export const ok = (a: number) => a === 1;";
  const [mutant] = mutants(source);

  expect(mutant && applyMutant(source, mutant)).toBe("export const ok = (a: number) => a !== 1;");
});

test("each mutant runs the tests in a sandbox: killed when a test fails, survived when all pass", async () => {
  const repository = mkdtempSync(join(tmpdir(), "omfp-mutate-"));
  roots.push(repository);
  const root = join(repository, "ui");
  mkdirSync(join(root, "node_modules"), { recursive: true });
  const source = "export const clamp = (n: number) => (n > 10 ? 10 : n);\nexport const next = (n: number) => n + 1;\n";
  writeFileSync(join(root, "clamp.ts"), source);
  writeFileSync(
    join(root, "clamp.test.ts"),
    'import { expect, test } from "bun:test";\nimport { clamp, next } from "./clamp.ts";\n' +
      'test("clamps", () => { expect(clamp(11)).toBe(10); expect(clamp(3)).toBe(3); });\n' +
      'test("counts", () => { expect(next(1)).toBe(2); });\n',
  );

  const result = await mutate({ root, file: "clamp.ts", tests: ["clamp.test.ts"], jobs: 1, timeoutMs: 0 });

  // `n >= 10` returns 10 for 10 as well: no test tells them apart, so that mutant survives.
  expect(result?.mutants.map((mutant) => mutant.original)).toEqual([">", "+"]);
  expect(result?.outcomes).toEqual(["survived", "killed"]);
  expect(Object.isFrozen(result)).toBe(true);
  expect(Object.isFrozen(result?.mutants)).toBe(true);
  expect(Object.isFrozen(result?.mutants[0])).toBe(true);
  expect(Object.isFrozen(result?.outcomes)).toBe(true);
  expect(readFileSync(join(root, "clamp.ts"), "utf8")).toBe(source);
  // Three `bun test` runs: room for a loaded machine, beyond bun:test's 5 s default.
}, 60_000);

// spec: TST-134
test("the unmutated tests run once per job, all at once, before any mutant does", async () => {
  // Passes only beside another run of itself: each run leaves a mark in a folder all sandboxes share and waits for a
  // second one.
  const meets =
    'import { expect, test } from "bun:test";\nimport { readdirSync, writeFileSync } from "node:fs";\n' +
    'import { join } from "node:path";\nimport { next } from "./steps.ts";\n' +
    'const marks = join(import.meta.dir, "..", "marks");\n' +
    'test("meets another run", async () => {\n' +
    '  writeFileSync(join(marks, String(process.pid)), "");\n' +
    "  const until = Date.now() + 20_000;\n" +
    "  while (readdirSync(marks).length < 2 && Date.now() < until) await Bun.sleep(5);\n" +
    "  expect(readdirSync(marks).length).toBeGreaterThan(1);\n" +
    "  expect(next(1)).toBe(2);\n" +
    "}, 30_000);\n";
  const root = repositoryOf({ "steps.ts": STEPS, "steps.test.ts": meets });

  const result = await mutate({ root, file: "steps.ts", tests: ["steps.test.ts"], jobs: 2, timeoutMs: 0 });

  expect(result?.outcomes).toEqual(["killed", "survived"]);
}, 60_000);

// spec: TST-134
test("unmutated tests that fail in one of the jobs give no outcomes", async () => {
  // Passes for the first run only: the mark it leaves is in the way of every later one.
  const once =
    'import { test } from "bun:test";\nimport { writeFileSync } from "node:fs";\nimport { join } from "node:path";\n' +
    'import "./steps.ts";\n' +
    'test("is the first run", () => writeFileSync(join(import.meta.dir, "..", "marks", "first"), "", { flag: "wx" }));\n';
  const root = repositoryOf({ "steps.ts": STEPS, "steps.test.ts": once });

  expect(await mutate({ root, file: "steps.ts", tests: ["steps.test.ts"], jobs: 2, timeoutMs: 0 })).toBeUndefined();
}, 60_000);

// spec: TST-135
test("a mutant's run ends at its first failing test: killed, not waited for", async () => {
  // With `next` wrong the first test fails and the second would never end.
  const hangs =
    'import { expect, test } from "bun:test";\nimport { next } from "./steps.ts";\n' +
    'test("counts", () => { expect(next(1)).toBe(2); });\n' +
    'test("ends when it counts right", async () => {\n' +
    "  if (next(1) !== 2) await new Promise(() => setInterval(() => {}, 1_000));\n" +
    "}, 600_000);\n";
  const root = repositoryOf({ "steps.ts": STEPS, "steps.test.ts": hangs });

  const result = await mutate({ root, file: "steps.ts", tests: ["steps.test.ts"], jobs: 1, timeoutMs: 0 });

  expect(result?.outcomes).toEqual(["killed", "survived"]);
}, 60_000);

// spec: TST-135
test("outcomes are counted by kind, a run out of time apart from a failed test", () => {
  expect(tally(["killed", "timeout", "survived", "timeout", "killed", "killed"])).toEqual({
    killed: 3,
    timeout: 2,
    survived: 1,
  });
  expect(tally([])).toEqual({ killed: 0, timeout: 0, survived: 0 });
});
