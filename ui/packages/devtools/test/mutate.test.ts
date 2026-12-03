/** The mutation tester: which mutants a source has, and their outcomes against real `bun test` runs. */

import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyMutant, mutants, mutate } from "../src/mutate.ts";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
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
  expect(readFileSync(join(root, "clamp.ts"), "utf8")).toBe(source);
  // Three `bun test` runs: room for a loaded machine, beyond bun:test's 5 s default.
}, 60_000);
