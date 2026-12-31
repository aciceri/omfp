/**
 * The mutation gate (TST-121, TST-136, TST-140, `just mutants-gate`): every mutant of each module runs its tests
 * (`mutate.ts`), and a module fails when its score, the share of its mutants the tests kill (a timeout counts as
 * killed), falls under its floor. A floor of 100 means no surviving mutant; lower floors are where the tests are not
 * strong enough yet, and only ever go up. Prints each module's score, how many of its mutants a failing test killed,
 * how many ran out of time and how many survived (TST-135), then its survivors; exits 1 when a module fails.
 *
 * `--shard i/n` runs only the `i`-th of `n` disjoint shares of the modules (`shard`), which together are all of them:
 * CI runs each share as a job of its own (`just mutants-gate-shard i n`). Four mutants run at a time, one per CPU of a
 * GitHub runner. The three targets that exercise the entire kernel suite first try their small unit tests. Every
 * change that passes those still has to pass the same integration tests under one deadline (TST-138).
 *
 * CLI, from `ui/`: `bun packages/devtools/src/mutate-gate.ts [--jobs 4] [--shard 1/1]`.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { cliLimits, mutate, type Outcome, tally } from "./mutate.ts";

/**
 * A module under the gate: its source and tests (relative to `ui/`), its minimum score in percent, and how many
 * seconds its run took on a CI runner two mutants at a time (what balances the shards).
 */
export interface Target {
  readonly file: string;
  readonly tests: readonly string[];
  readonly first?: string;
  readonly min: number;
  readonly seconds: number;
}

// Test pure swarm decisions directly. A faulty schedule can keep dispatching before a live test gets a turn.
const swarmTests = ["packages/daemon/test/swarm/schedule.test.ts", "packages/daemon/test/swarm/reviews.test.ts"];

/**
 * The floors under the scores measured when each module came under the gate (2026-12-03): the reducer 65.85%, rpc
 * 44.44%, the event log 62.5%, the registry 64.28%, the supervisor 64.28%, approvals 54.09% (thread host) and 50%
 * (kernel), files 58.99% (`files.ts`) and 86.66% (`select.ts`), the scheduler 81.53% (`cron.ts`), 50% (`clock.ts`) and
 * 55.89% (`declared.ts`). The RPC, event log and registry tests now kill 54/55, 12/12 and 15/17 respectively.
 * Raise a floor whenever its tests kill more. The seconds are each module's share of the unsharded gate in CI run 47105656843
 * (2026-12-03), with local estimates for swarm and native approvals. Remeasure when a run changes much.
 */
const modules: readonly Target[] = [
  { file: "packages/core/src/reducer.ts", tests: ["packages/core/test"], min: 65, seconds: 23 },
  { file: "packages/daemon/src/swarm/schedule.ts", tests: swarmTests, min: 100, seconds: 12 },
  { file: "packages/daemon/src/swarm/control.ts", tests: swarmTests, min: 100, seconds: 8 },
  {
    file: "packages/daemon/src/native/approvals.ts",
    tests: ["packages/daemon/test/agent/approval-lifetime.test.ts"],
    min: 100,
    seconds: 12,
  },
  {
    file: "packages/daemon/src/native/acp-permission.ts",
    tests: ["packages/daemon/test/agent/acp-permission.test.ts"],
    min: 100,
    seconds: 3,
  },
  {
    file: "packages/daemon/src/rpc.ts",
    first: "packages/daemon/test/kernel/rpc.test.ts",
    tests: ["packages/daemon/test/supervisor.test.ts", "packages/daemon/test/kernel"],
    min: 98,
    seconds: 102,
  },
  {
    file: "packages/daemon/src/kernel/event-log.ts",
    first: "packages/daemon/test/kernel/topics.test.ts",
    tests: ["packages/daemon/test/kernel"],
    min: 100,
    seconds: 42,
  },
  {
    file: "packages/daemon/src/kernel/registry.ts",
    first: "packages/daemon/test/kernel/topics.test.ts",
    tests: ["packages/daemon/test/kernel"],
    min: 88,
    seconds: 40,
  },
  {
    file: "packages/daemon/src/supervisor.ts",
    tests: ["packages/daemon/test/supervisor.test.ts"],
    min: 60,
    seconds: 85,
  },
  {
    file: "packages/daemon/src/pi/features/approvals.ts",
    tests: ["packages/daemon/test/approvals"],
    min: 55,
    seconds: 196,
  },
  {
    file: "packages/daemon/src/features/approvals.ts",
    tests: ["packages/daemon/test/approvals"],
    min: 45,
    seconds: 37,
  },
  {
    file: "packages/daemon/src/features/files/files.ts",
    tests: ["packages/daemon/test/files"],
    min: 55,
    seconds: 142,
  },
  {
    file: "packages/daemon/src/features/files/select.ts",
    tests: ["packages/daemon/test/files/bounded.test.ts"],
    min: 85,
    seconds: 14,
  },
  {
    file: "packages/daemon/src/features/jobs/cron.ts",
    tests: ["packages/daemon/test/jobs/cron.test.ts"],
    min: 80,
    seconds: 85,
  },
  {
    file: "packages/daemon/src/features/jobs/clock.ts",
    tests: ["packages/daemon/test/jobs/declared.test.ts"],
    min: 45,
    seconds: 32,
  },
  {
    file: "packages/daemon/src/features/jobs/declared.ts",
    tests: ["packages/daemon/test/jobs/declared.test.ts"],
    min: 55,
    seconds: 413,
  },
];
function copyTargets(targets: readonly Target[]) {
  return Object.freeze(
    targets.map(({ tests, ...target }) => Object.freeze({ ...target, tests: Object.freeze([...tests]) })),
  );
}

export const TARGETS = copyTargets(modules);

/** The share of `outcomes` that are not survivors, in percent (100 without mutants). */
export function score(outcomes: readonly Outcome[]): number {
  if (outcomes.length === 0) return 100;
  return (outcomes.filter((outcome) => outcome === "killed" || outcome === "timeout").length * 100) / outcomes.length;
}

/**
 * The `index`-th (from 1) of `count` disjoint shares of `targets` that together are all of them, in their order. The
 * slowest target first, each goes to the share with the fewest seconds so far (the first of equal ones), which keeps
 * the slowest share short without splitting a target.
 */
export function shard(targets: readonly Target[], index: number, count: number): readonly Target[] {
  const totals = Array.from({ length: Math.min(count, targets.length) }, () => 0);
  const owner = new Map<Target, number>();
  for (const target of [...targets].sort((a, b) => b.seconds - a.seconds)) {
    const least = totals.indexOf(Math.min(...totals));
    totals[least] = (totals[least] ?? 0) + target.seconds;
    owner.set(target, least + 1);
  }
  return copyTargets(targets.filter((target) => owner.get(target) === index));
}

/** `--shard`'s `i/n`; `undefined` unless it is two numbers with 1 ≤ i ≤ n. */
export function parseShard(spec: string): { index: number; count: number } | undefined {
  const [, index = 0, count = 0] = /^(\d+)\/(\d+)$/.exec(spec)?.map(Number) ?? [];
  return !Number.isSafeInteger(count) || index < 1 || index > count ? undefined : { index, count };
}

/**
 * Mutates each of `targets` (paths relative to `root`, `jobs` mutants at a time) and prints through `log` its score
 * and survivors; resolves whether every module reached its floor and its tests passed without a mutant, as many at a
 * time as its mutants run (TST-134).
 */
export async function gate(
  targets: readonly Target[],
  { root, jobs }: { root: string; jobs: number },
  log: (line: string) => void = console.log,
): Promise<boolean> {
  let failed = false;
  for (const target of copyTargets(targets)) {
    const lines = readFileSync(join(root, target.file), "utf8").split("\n");
    const result = await mutate({ ...target, root, jobs, timeoutMs: 0 });
    if (result === undefined) {
      const first = target.first ? `bun test ${target.first} then ` : "";
      log(
        `${target.file}: the tests fail without any mutant, up to ${jobs} at a time (${first}bun test ${target.tests.join(" ")}) FAIL`,
      );
      failed = true;
      continue;
    }
    const percent = score(result.outcomes);
    const passed = percent >= target.min;
    failed ||= !passed;
    const { killed, timeout, survived } = tally(result.outcomes);
    log(
      `${target.file}: ${Math.floor(percent * 100) / 100}% of ${result.mutants.length} mutants: ${killed} killed, ` +
        `${timeout} timed out, ${survived} survived (min ${target.min}%)${passed ? "" : " FAIL"}`,
    );
    for (const [index, mutant] of result.mutants.entries()) {
      if (result.outcomes[index] !== "survived") continue;
      const shown =
        mutant.replacement === "" ? `drop ${mutant.original}` : `${mutant.original} → ${mutant.replacement}`;
      log(`  survived: ${target.file}:${mutant.line}  ${shown}  | ${lines[mutant.line - 1]?.trim()}`);
    }
  }
  return !failed;
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: { jobs: { type: "string", default: "4" }, shard: { type: "string", default: "1/1" } },
  });
  const share = parseShard(values.shard);
  if (share === undefined) {
    console.error(`--shard ${values.shard}: expected i/n with 1 ≤ i ≤ n`);
    process.exit(2);
  }
  const targets = shard(TARGETS, share.index, share.count);
  process.exitCode = (await gate(targets, { root: process.cwd(), ...cliLimits(values.jobs) })) ? 0 : 1;
}
