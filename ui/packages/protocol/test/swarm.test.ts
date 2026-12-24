/** Check plans and allowances at the protocol boundary (PRT-640, PRT-647). */
import { expect, test } from "bun:test";
import { decode } from "@omfp/core";
import { Commit, SwarmPlan, SwarmRepair, SwarmTask } from "@omfp/protocol";

const lead = { id: "lead", goal: "Compare the fixes", on: "desk" };
const fix = { id: "fix", goal: "Fix the queue", parent: "lead" };
const check = { id: "check", goal: "Check the queue", parent: "lead", after: ["fix"] };
const pool = [
  { name: "desk", offer: "pi" },
  { name: "laptop", offer: "b".repeat(64) },
];
const input = {
  version: 1,
  workspaceId: "a".repeat(26),
  requestId: "r1",
  access: "full",
  slots: 2,
  depth: 2,
  retries: 0,
  pool,
  tasks: [lead, fix, check],
} satisfies SwarmPlan;

// spec: PRT-640
test("a run names one coordinator, a finite pool and ordered, acyclic prerequisites", () => {
  const raw = structuredClone(input);
  const plan = SwarmPlan(raw);
  expect(plan).toEqual(input);
  if (!raw.pool[0] || !raw.tasks[2]) throw new Error("The input needs two seats and three tasks for the alias check.");
  raw.pool[0].name = "reassigned";
  raw.tasks.push(fix);
  raw.tasks[2].goal = "changed";
  expect(plan).toEqual(input);
  expect(Object.isFrozen(plan)).toBe(true);
  expect(Object.isFrozen(plan.pool[1])).toBe(true);
  expect(Object.isFrozen(plan.tasks)).toBe(true);
  expect(Object.isFrozen(plan.tasks[2]?.after)).toBe(true);
  expect(SwarmPlan({ ...input, access: "supervised", depth: 0, tasks: [lead] }).tasks).toEqual([lead]);
  expect(SwarmTask({ ...fix, after: [] })).toEqual({ ...fix, after: [] });
});

// spec: PRT-640
test("a missing grant, out-of-bounds work or ambiguous dependency cannot broaden a run", () => {
  for (const change of [
    { version: 2 },
    { access: undefined },
    { access: "yolo" },
    { access: null },
    { slots: 0 },
    { slots: 33 },
    { depth: 1.5 },
    { depth: 9 },
    { depth: 0 },
    { retries: -1 },
    { retries: 4 },
    { extra: true },
    { requestId: "" },
    { workspaceId: "" },
    { pool: [] },
    { pool: [...pool, pool[0]] },
    { pool: [...pool, { name: "alias", offer: "pi" }] },
    { pool: [{ name: "other", offer: "pi" }] },
    { tasks: [] },
    { tasks: [fix] },
    { tasks: [lead, lead] },
    { tasks: [lead, fix, fix] },
    { tasks: [lead, { ...fix, parent: "other" }] },
    { tasks: [lead, check, fix] },
    { tasks: [lead, { ...fix, after: ["lead"] }] },
    { tasks: [lead, fix, { ...check, parent: "fix" }] },
    { tasks: [lead, fix, { ...check, after: ["fix", "fix"] }] },
    { tasks: [lead, { ...fix, on: null }] },
    { tasks: [lead, { ...fix, access: "full" }] },
    { tasks: [lead, { ...fix, goal: " " }] },
    { tasks: [lead, { ...fix, goal: "a".repeat(8193) }] },
    { tasks: [lead, ...Array.from({ length: 64 }, (_, n) => ({ ...fix, id: `work${n}` }))] },
  ])
    expect(() => SwarmPlan({ ...input, ...change })).toThrow(decode.Invalid);
});

// spec: PRT-647
test("a budget names its unit and prices every approved account exactly once", () => {
  const turns = { unit: "turns", limit: 5 } as const;
  expect(SwarmPlan({ ...input, budget: turns }).budget).toEqual(turns);
  const a = { member: "desk", perTurn: 3 },
    b = { member: "laptop", perTurn: 6 };
  const budget = { unit: "estimatedUsdCents", limit: 27, prices: [a, b] };
  const plan = SwarmPlan({ ...input, budget });
  a.perTurn = 500;
  expect(plan.budget).toMatchObject({ prices: [{ member: "desk", perTurn: 3 }, b] });
  expect(Object.isFrozen(plan.budget)).toBe(true);
  for (const invalid of [
    null,
    {},
    { unit: "tokens", limit: 3 },
    { ...turns, prices: [] },
    { ...turns, limit: 0 },
    { ...turns, limit: 1.5 },
    { ...turns, limit: 1000000001 },
    { ...budget, prices: [a] },
    { ...budget, prices: [b, b] },
    { ...budget, prices: [b, { ...a, member: "elsewhere" }] },
    { ...budget, prices: [a, { ...b, perTurn: 0 }] },
    { ...budget, prices: [a, { ...b, perTurn: Infinity }] },
  ]) {
    expect(decode.decodeOrUndefined(SwarmPlan, { ...input, budget: invalid })).toBeUndefined();
  }
});

// spec: PRT-651
test("only the launcher can choose a repair worker and only the daemon supplies reviewed inputs", () => {
  const base = "1".repeat(40);
  const target = { name: "t", suite: "fast", branch: "main", base, offer: "a".repeat(64) };
  const plan = { ...input, target, repairOn: "desk" };
  expect(SwarmPlan(plan).repairOn).toBe("desk");
  expect(SwarmPlan({ ...input, target })).not.toHaveProperty("repairOn");
  const repair = { kind: "conflict", from: base, patches: ["2".repeat(40)] };
  for (const raw of [
    { ...input, repairOn: "desk" },
    { ...plan, repairOn: "elsewhere" },
    { ...plan, repairOn: null },
    { ...plan, tasks: [{ ...lead, repair }] },
  ])
    expect(() => SwarmPlan(raw)).toThrow(decode.Invalid);
  const saved = SwarmRepair(repair);
  repair.patches[0] = "4".repeat(40);
  expect(saved.patches).toEqual([Commit("2".repeat(40))]);
  expect(Object.isFrozen(saved.patches)).toBe(true);
  for (const bad of [
    { ...repair, patches: [] },
    { ...repair, kind: "checks" },
    { ...repair, kind: "checks", candidate: base },
    { ...repair, patches: ["c".repeat(64)] },
  ])
    expect(() => SwarmRepair(bad)).toThrow(decode.Invalid);
});
