/**
 * The mutation gate (TST-121, `just mutants-gate`): every mutant of each module below runs that module's tests
 * (`mutate.ts`), and a module fails when its score, the share of its mutants the tests kill (a timeout counts as
 * killed), falls under its floor. A floor of 100 means no surviving mutant; lower floors are where the tests are not
 * strong enough yet, and only ever go up. Prints each module's score and survivors; exits 1 when a module fails.
 *
 * CLI, from `ui/`: `bun packages/devtools/src/mutate-gate.ts [--jobs 2]`.
 */

import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { mutate } from "./mutate.ts";

/** A module under the gate: its source and tests (relative to `ui/`) and its minimum score in percent. */
export interface Target {
  file: string;
  tests: string[];
  min: number;
}

/**
 * The floors under the scores measured when each module came under the gate (2026-12-03): the reducer 65.85%, rpc
 * 44.44%, the event log 62.5%, the registry 64.28%, the supervisor 64.28%, approvals 55.17% (thread host) and 50%
 * (kernel), files 58.99% (`files.ts`) and 86.66% (`select.ts`), the scheduler 81.53% (`cron.ts`), 50% (`clock.ts`) and
 * 55.89% (`declared.ts`). Each module runs its fastest tests that exercise it. No module is at 100% yet; raise a floor
 * whenever its tests kill more.
 */
export const TARGETS: Target[] = [
  { file: "packages/core/src/reducer.ts", tests: ["packages/core/test"], min: 65 },
  {
    file: "packages/daemon/src/rpc.ts",
    tests: ["packages/daemon/test/supervisor.test.ts", "packages/daemon/test/kernel"],
    min: 40,
  },
  { file: "packages/daemon/src/kernel/event-log.ts", tests: ["packages/daemon/test/kernel"], min: 60 },
  { file: "packages/daemon/src/kernel/registry.ts", tests: ["packages/daemon/test/kernel"], min: 60 },
  { file: "packages/daemon/src/supervisor.ts", tests: ["packages/daemon/test/supervisor.test.ts"], min: 60 },
  { file: "packages/daemon/src/pi/features/approvals.ts", tests: ["packages/daemon/test/approvals"], min: 55 },
  { file: "packages/daemon/src/features/approvals.ts", tests: ["packages/daemon/test/approvals"], min: 45 },
  { file: "packages/daemon/src/features/files/files.ts", tests: ["packages/daemon/test/files"], min: 55 },
  {
    file: "packages/daemon/src/features/files/select.ts",
    tests: ["packages/daemon/test/files/bounded.test.ts"],
    min: 85,
  },
  { file: "packages/daemon/src/features/jobs/cron.ts", tests: ["packages/daemon/test/jobs/cron.test.ts"], min: 80 },
  {
    file: "packages/daemon/src/features/jobs/clock.ts",
    tests: ["packages/daemon/test/jobs/declared.test.ts"],
    min: 45,
  },
  {
    file: "packages/daemon/src/features/jobs/declared.ts",
    tests: ["packages/daemon/test/jobs/declared.test.ts"],
    min: 55,
  },
];

/** The share of `outcomes` that are not survivors, in percent (100 without mutants). */
export function score(outcomes: string[]): number {
  if (outcomes.length === 0) return 100;
  return (outcomes.filter((outcome) => outcome !== "survived").length * 100) / outcomes.length;
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { jobs: { type: "string", default: "2" } } });
  let failed = false;
  for (const target of TARGETS) {
    const lines = readFileSync(target.file, "utf8").split("\n");
    const result = await mutate({
      root: process.cwd(),
      file: target.file,
      tests: target.tests,
      jobs: Number(values.jobs),
      timeoutMs: 0,
    });
    if (result === undefined) {
      console.log(`${target.file}: the tests fail without any mutant (bun test ${target.tests.join(" ")}) FAIL`);
      failed = true;
      continue;
    }
    const percent = score(result.outcomes);
    const passed = percent >= target.min;
    failed ||= !passed;
    const survivors = result.outcomes.filter((outcome) => outcome === "survived").length;
    console.log(
      `${target.file}: ${Math.floor(percent * 100) / 100}% of ${result.mutants.length} mutants killed, ` +
        `${survivors} survived (min ${target.min}%)${passed ? "" : " FAIL"}`,
    );
    for (const [index, mutant] of result.mutants.entries()) {
      if (result.outcomes[index] !== "survived") continue;
      const shown =
        mutant.replacement === "" ? `drop ${mutant.original}` : `${mutant.original} → ${mutant.replacement}`;
      console.log(`  survived: ${target.file}:${mutant.line}  ${shown}  | ${lines[mutant.line - 1]?.trim()}`);
    }
  }
  process.exitCode = failed ? 1 : 0;
}
