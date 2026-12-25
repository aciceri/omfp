/** The mutation gate's shards, swarm decisions and tool approvals (TST-121, TST-136, TST-140). */

import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gate, parseShard, score, shard, TARGETS, type Target } from "../src/mutate-gate.ts";

const target = (file: string, seconds: number): Target => ({ file, tests: [], min: 0, seconds });
const files = (targets: readonly Target[]) => targets.map((each) => each.file);

// spec: TST-136, TST-140
test("the gate requires every scheduling, control and native approval mutation to be caught", () => {
  expect(Object.isFrozen(TARGETS)).toBe(true);
  for (const [source, suite] of [
    ["swarm/schedule", "swarm/schedule"],
    ["swarm/control", "swarm/schedule"],
    ["native/approvals", "agent/approval-lifetime"],
    ["native/acp-permission", "agent/acp-permission"],
  ] as const) {
    const file = `packages/daemon/src/${source}.ts`;
    const target = TARGETS.find((t) => t.file === file);
    expect(target?.min).toBe(100);
    expect(Object.isFrozen(target)).toBe(true);
    expect(Object.isFrozen(target?.tests)).toBe(true);
    expect(target?.tests).toContain(`packages/daemon/test/${suite}.test.ts`);
  }
});

// spec: TST-121
test("the shards of the gate are disjoint and together mutate every module, in the gate's order", () => {
  for (const count of [1, 2, 3, 4, TARGETS.length + 1]) {
    const shares = Array.from({ length: count }, (_, index) => shard(TARGETS, index + 1, count));
    expect(shares.flatMap(files).sort()).toEqual(files(TARGETS).sort());
    for (const share of shares) {
      expect(files(share)).toEqual(files(TARGETS).filter((file) => files(share).includes(file)));
    }
  }
});

// spec: TST-121
test("the slowest module gets a shard of its own when the others fill the rest", () => {
  const targets = [target("a", 10), target("b", 40), target("c", 20), target("d", 15), target("e", 5)];
  expect([1, 2, 3].map((index) => files(shard(targets, index, 3)))).toEqual([["b"], ["c", "e"], ["a", "d"]]);
});

// spec: TST-121, TST-137
test("--shard takes i/n with 1 ≤ i ≤ n and nothing else", () => {
  expect(parseShard("2/3")).toEqual({ index: 2, count: 3 });
  expect(parseShard("1/1")).toEqual({ index: 1, count: 1 });
  for (const wrong of ["0/2", "3/2", "1", "a/b", "1/2/3", "", "1/9007199254740992"])
    expect(parseShard(wrong)).toBeUndefined();
  expect(shard(TARGETS, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER)).toEqual([]);
});

// spec: TST-121, TST-134, TST-135, TST-138
test("the gate fails a module under its floor or whose tests fail unmutated, and names each survivor", async () => {
  const repository = mkdtempSync(join(tmpdir(), "omfp-mutate-gate-"));
  try {
    const root = join(repository, "ui");
    mkdirSync(join(root, "node_modules"), { recursive: true });
    const write = (file: string, text: string) => writeFileSync(join(root, file), text);
    write(
      "clamp.ts",
      "export const clamp = (n: number) => (n > 10 ? 10 : n);\nexport const next = (n: number) => n + 1;\n",
    );
    write(
      "clamp.test.ts",
      'import { expect, test } from "bun:test";\nimport { clamp, next } from "./clamp.ts";\n' +
        'test("clamps", () => { expect(clamp(11)).toBe(10); expect(clamp(3)).toBe(3); });\n' +
        'test("counts", () => { expect(next(1)).toBe(2); });\n',
    );
    write("plain.ts", 'export const name = "plain";\n');
    write("plain.test.ts", 'import { expect, test } from "bun:test";\ntest("fails", () => { expect(1).toBe(2); });\n');
    const lines: string[] = [];
    const run = (targets: readonly Target[]) => gate(targets, { root, jobs: 1 }, (line) => lines.push(line));

    // Half of clamp's mutants survive: 50% passes a floor of 50 and fails one of 51.
    expect(await run([{ ...target("clamp.ts", 1), tests: ["clamp.test.ts"], min: 50 }])).toBe(true);
    expect(lines).toEqual([
      "clamp.ts: 50% of 2 mutants: 1 killed, 0 timed out, 1 survived (min 50%)",
      "  survived: clamp.ts:1  > → >=  | export const clamp = (n: number) => (n > 10 ? 10 : n);",
    ]);
    lines.length = 0;
    const higher = { ...target("clamp.ts", 1), tests: ["clamp.test.ts"], min: 51 };
    const pending = run([higher]);
    higher.min = 50;
    expect(await pending).toBe(false);
    expect(lines[0]).toBe("clamp.ts: 50% of 2 mutants: 1 killed, 0 timed out, 1 survived (min 51%) FAIL");
    lines.length = 0;
    expect(await run([{ ...target("plain.ts", 1), tests: ["plain.test.ts"], min: 0 }])).toBe(false);
    expect(lines).toEqual([
      "plain.ts: the tests fail without any mutant, up to 1 at a time (bun test plain.test.ts) FAIL",
    ]);
  } finally {
    rmSync(repository, { recursive: true, force: true });
  }
}, 60_000);

// spec: TST-134, TST-135, TST-138
test("a focused gate still runs every clean suite and requires both stages for survival", async () => {
  const repository = mkdtempSync(join(tmpdir(), "omfp-focus-"));
  try {
    const root = join(repository, "ui");
    mkdirSync(join(root, "node_modules"), { recursive: true });
    const write = (file: string, body: string) => writeFileSync(join(root, file), body);
    write("counts.ts", "export const next = (n: number) => n + 1; export const previous = (n: number) => n - 1;");
    const trace = join(repository, "runs");
    writeFileSync(trace, "");
    const check = (name: "next" | "previous", expected: number) =>
      write(
        `${name}.test.ts`,
        `
      import { appendFileSync } from "node:fs";
      import { expect, test } from "bun:test";
      import { ${name} } from "./counts.ts";
      test("${name}", () => {
        appendFileSync("../runs", "${name} ");
        expect(${name}(1)).toBe(${expected});
      });
    `,
      );
    check("next", 2);
    check("previous", 0);
    const selection = { ...target("counts.ts", 1), first: "next.test.ts", tests: ["previous.test.ts"], min: 100 };
    const run = () => gate([selection], { root, jobs: 1 }, () => {});
    const initial = run();
    // Editing the next selection must not replace the full tests while the focused process runs.
    selection.tests[0] = "next.test.ts";
    expect(await initial).toBe(true);
    selection.tests[0] = "previous.test.ts";
    // The clean pair, the first failure, and a mutant that only the second test catches.
    expect(readFileSync(trace, "utf8")).toBe("next previous next next previous ");
    writeFileSync(trace, "");
    check("previous", 1);
    expect(await run()).toBe(false);
    check("next", 0);
    check("previous", 0);
    expect(await run()).toBe(false);
    expect(readFileSync(trace, "utf8")).toBe("next previous next ");
  } finally {
    rmSync(repository, { recursive: true, force: true });
  }
}, 60000);

test("a module without mutants scores 100", () => {
  expect(score([])).toBe(100);
  expect(score(["killed", "timeout", "survived", "survived"])).toBe(50);
});
