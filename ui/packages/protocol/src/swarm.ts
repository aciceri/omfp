/** A task can wait for an earlier sibling, never an ancestor that is waiting for it (PRT-640). */
import { decode } from "@omfp/core";
import { Destination, HarnessAccess, HarnessIdentity, ProfileName } from "./harness.ts";
import { Commit, Publication, SwarmRepair, SwarmTarget } from "./publication.ts";

const { bounded, exact, int, optional, str, struct, where } = decode;
export const SwarmVersion: decode.Decoder<1> = (raw) => (raw === 1 ? 1 : decode.fail());
export const SwarmDepth = where(int, (n) => n >= 0 && n <= 8);
export const SwarmSlots = where(int, (n) => n > 0 && n <= 32);
export const SwarmRetries = where(int, (n) => n >= 0 && n <= 3);
export const SwarmWorkspace = where(str, (s) => /^[a-f0-9]{26}$/.test(s));
export const SwarmGoal = where(str, (s) => s.length <= 8192 && s.trim().length > 0 && !s.includes("\0"));
const fields = {
  id: ProfileName,
  goal: SwarmGoal,
  on: optional(ProfileName),
  role: optional(decode.oneOf(["writer", "reviewer"])),
  after: optional(bounded(ProfileName, 16)),
};
export const SwarmTask = exact(struct({ ...fields, parent: optional(ProfileName) }));
export const SwarmDelegation = exact(struct({ tasks: bounded(exact(struct(fields)), 16, 1) }));
export type SwarmDelegation = decode.Of<typeof SwarmDelegation>;
export type SwarmTask = decode.Of<typeof SwarmTask>;
const seat = exact(struct({ name: ProfileName, offer: Destination }));

/** A single pass proves one tree with a topological order, including the implicit wait for all children. */
export function validTasks(
  tasks: readonly SwarmTask[],
  depth: number,
  pool: readonly { readonly name: string }[],
  target?: SwarmTarget,
): boolean {
  const names = new Set(pool.map((p) => p.name));
  if (names.size !== pool.length || tasks.length === 0 || tasks.length > 64) return false;
  const levels = new Map<string, { parent: string | undefined; level: number }>();
  const writers = new Set<string>();
  for (const { id, parent, on, after = [], role } of tasks) {
    if (role && (!target || !parent || (role === "reviewer" && !writers.has(parent)))) return false;
    if (role === "writer") writers.add(id);
    if (levels.has(id) || (on !== undefined && !names.has(on))) return false;
    if (parent === undefined) {
      if (levels.size > 0 || after.length) return false;
      levels.set(id, { parent, level: 0 });
    } else {
      const prior = levels.get(parent);
      if (!prior || prior.level >= depth || new Set(after).size !== after.length) return false;
      if (after.some((key) => levels.get(key)?.parent !== parent)) return false;
      levels.set(id, { parent, level: prior.level + 1 });
    }
  }
  return true;
}

/** PRT-647. Amounts are positive whole units. A price is the owner's estimate for one OMFP turn. */
export const SwarmAmount = where(int, (n) => n > 0 && n <= 1_000_000_000);
const SwarmBudget = decode.tagged("unit", {
  turns: exact(struct({ unit: decode.oneOf(["turns"]), limit: SwarmAmount })),
  estimatedUsdCents: exact(
    struct({
      unit: decode.oneOf(["estimatedUsdCents"]),
      limit: SwarmAmount,
      prices: bounded(exact(struct({ member: ProfileName, perTurn: SwarmAmount })), 32, 1),
    }),
  ),
});
export type SwarmBudget = decode.Of<typeof SwarmBudget>;

function priced(pool: readonly { readonly name: string }[], budget?: SwarmBudget) {
  if (budget?.unit !== "estimatedUsdCents") return true;
  const names = new Set(budget.prices.map((p) => p.member));
  return names.size === budget.prices.length && names.size === pool.length && pool.every((p) => names.has(p.name));
}

export function priceFor(budget: SwarmBudget | undefined, member: string) {
  if (budget?.unit !== "estimatedUsdCents") return 1;
  return budget.prices.find((p) => p.member === member)?.perTurn ?? decode.fail();
}

export const SwarmPlan = where(
  exact(
    struct({
      version: SwarmVersion,
      requestId: ProfileName,
      workspaceId: SwarmWorkspace,
      access: HarnessAccess,
      slots: SwarmSlots,
      depth: SwarmDepth,
      retries: SwarmRetries,
      budget: optional(SwarmBudget),
      pool: bounded(seat, 32, 1),
      tasks: bounded(SwarmTask, 64, 1),
      target: optional(SwarmTarget),
      repairOn: optional(ProfileName),
    }),
  ),
  ({ tasks, depth, pool, access, target, budget, repairOn }) =>
    (!repairOn || (!!target && tasks.length <= 62 && pool.some((p) => p.name === repairOn))) &&
    priced(pool, budget) &&
    (!target || (access === "full" && depth >= 2)) &&
    new Set(pool.map((p) => p.offer)).size === pool.length &&
    validTasks(tasks, depth, pool, target),
);
export type SwarmPlan = decode.Of<typeof SwarmPlan>;

const { oneOf, tagged } = decode;
const count = where(int, (n) => n >= 0);
export const SwarmMember = tagged("kind", {
  pi: exact(struct({ kind: oneOf(["pi"]), name: ProfileName })),
  native: exact(struct({ kind: oneOf(["native"]), name: ProfileName, identity: exact(HarnessIdentity) })),
});
export type SwarmMember = decode.Of<typeof SwarmMember>;
const position = exact(struct({ member: ProfileName, threadId: ProfileName }));
export type SwarmPosition = decode.Of<typeof position>;
const reason = oneOf([
  "budget",
  "busy",
  "grant",
  "question",
  "dependency",
  "unavailable",
  "failed",
  "expired",
  "interrupted",
  "stopped",
]);
export type SwarmReason = decode.Of<typeof reason>;
const step = tagged("kind", {
  queued: exact(struct({ kind: oneOf(["queued"]), at: optional(position) })),
  working: exact(
    struct({ kind: oneOf(["working"]), at: position, until: count, through: count, guided: optional(decode.bool) }),
  ),
  waiting: exact(struct({ kind: oneOf(["waiting"]), at: position })),
  stopping: exact(struct({ kind: oneOf(["stopping"]), at: position })),
  stopped: exact(struct({ kind: oneOf(["stopped"]), at: optional(position) })),
  done: exact(struct({ kind: oneOf(["done"]), at: position, text: where(str, (s) => s.length <= 8192) })),
  failed: exact(struct({ kind: oneOf(["failed"]), at: optional(position), reason })),
  blocked: exact(struct({ kind: oneOf(["blocked"]), at: optional(position), reason })),
  uncertain: exact(struct({ kind: oneOf(["uncertain"]), at: position, reason })),
});
export type SwarmStep = decode.Of<typeof step>;
const job = exact(
  struct({
    task: SwarmTask,
    attempt: count,
    refusals: count,
    seen: count,
    step,
    note: optional(SwarmGoal),
    commit: optional(Commit),
    repair: optional(SwarmRepair),
  }),
);
export type SwarmJob = decode.Of<typeof job>;

/** Charge a claim when recorded and release it only for confirmed non-admission. No second balance to reconcile. */
export function swarmSpend(run: { readonly jobs: readonly SwarmJob[]; readonly budget?: SwarmBudget }) {
  let total = 0;
  for (const { attempt, refusals, step } of run.jobs) {
    if (step.at) total += (attempt - refusals) * priceFor(run.budget, step.at.member);
  }
  return total;
}

/** AGT-538. Each writer needs at least one independent child reviewing exactly its final commit. */
export function reviewed({ jobs, target }: { readonly jobs: readonly SwarmJob[]; readonly target?: SwarmTarget }) {
  if (!target || jobs.some((j) => j.step.kind !== "done")) return;
  const accepted = new Set<string>();
  const writers = new Map(jobs.filter((j) => j.task.role === "writer").map((j) => [j.task.id, j.commit]));
  for (const { task, step, commit } of jobs) {
    if (task.role !== "reviewer" || !task.parent || !commit || writers.get(task.parent) !== commit) continue;
    if (step.kind !== "done" || step.text.split(/\r?\n/, 1)[0] !== `APPROVE ${commit}`) return;
    accepted.add(task.parent);
  }
  const repair = jobs.find((j) => j.repair);
  const patches: Commit[] = [];
  for (const [id, commit] of writers) {
    if (!commit || commit === target.base || !accepted.has(id)) return;
    // A repair already joins its reviewed inputs. Applying them first would repeat the original conflict.
    if (id === repair?.task.id) patches.unshift(commit);
    else patches.push(commit);
  }
  return patches.length ? Object.freeze(patches) : undefined;
}
export const SwarmView = where(
  exact(
    struct({
      version: SwarmVersion,
      runId: ProfileName,
      workspaceId: SwarmWorkspace,
      access: HarnessAccess,
      depth: SwarmDepth,
      slots: SwarmSlots,
      retries: SwarmRetries,
      budget: optional(SwarmBudget),
      revision: count,
      epoch: count,
      mode: oneOf(["running", "paused", "stopped"]),
      pool: bounded(SwarmMember, 32, 1),
      jobs: bounded(job, 64, 1),
      target: optional(SwarmTarget),
      repairOn: optional(ProfileName),
      publication: optional(Publication),
      received: optional(ProfileName),
    }),
  ),
  (run) => {
    if (
      !validTasks(
        run.jobs.map((j) => j.task),
        run.depth,
        run.pool,
        run.target,
      )
    )
      return false;
    if (
      run.received &&
      (run.target ||
        run.jobs.length !== 1 ||
        run.pool.length !== 1 ||
        run.depth !== 0 ||
        run.slots !== 1 ||
        run.access !== "full" ||
        run.pool[0]?.kind !== "native")
    )
      return false;
    if (!priced(run.pool, run.budget) || (run.received && run.budget)) return false;
    if (run.target && (run.access !== "full" || run.depth < 2)) return false;
    if (run.repairOn && (!run.target || !run.pool.some((p) => p.name === run.repairOn))) return false;
    const correction = run.jobs.findIndex((j) => j.repair);
    if (correction >= 0) {
      const fix = run.jobs[correction];
      const reviewer = run.jobs[correction + 1]?.task;
      if (
        !run.target ||
        !run.repairOn ||
        !fix?.repair ||
        fix.task.role !== "writer" ||
        fix.task.on !== run.repairOn ||
        fix.task.parent !== run.jobs[0]?.task.id ||
        reviewer?.role !== "reviewer" ||
        reviewer.parent !== fix.task.id ||
        run.jobs.some((j, i) => i !== correction && j.repair)
      )
        return false;
      const previous = reviewed({ jobs: run.jobs.slice(1, correction), target: run.target });
      if (
        !previous ||
        previous.length !== fix.repair.patches.length ||
        fix.repair.patches.some((p, i) => p !== previous[i])
      )
        return false;
    }
    if (run.publication) {
      if (!run.target || run.jobs.some((j) => j.step.kind !== "done")) return false;
      if (run.publication.kind !== "failed" && !reviewed(run)) return false;
    }
    const members = new Set(run.pool.map((p) => p.name));
    const threads = new Set<string>();
    const children = new Map<string, number>();
    for (const { task } of run.jobs) if (task.parent) children.set(task.parent, (children.get(task.parent) ?? 0) + 1);
    for (const { task, attempt, refusals, seen, step, note, commit } of run.jobs) {
      if (commit && (!step.at || (!run.received && (!task.role || commit.length !== run.target?.base.length))))
        return false;
      if (task.role && (step.kind === "done" || step.kind === "waiting") && !commit) return false;
      const n = children.get(task.id) ?? 0;
      if (run.mode === "stopped" && !["done", "failed", "stopped", "stopping"].includes(step.kind)) return false;
      if (attempt === refusals && ["working", "waiting", "uncertain", "stopping", "done"].includes(step.kind))
        return false;
      if (step.kind === "blocked" && step.reason === "budget" && !run.budget) return false;
      if (step.kind === "working" && step.guided && !note) return false;
      if (step.kind === "waiting" && seen === n) return false;
      if (step.kind === "done" && seen !== n) return false;
      if (seen > n || refusals > attempt || (step.kind === "working" && (step.through < seen || step.through > n)))
        return false;
      if (step.at) {
        if (
          !attempt ||
          !members.has(step.at.member) ||
          (task.on && step.at.member !== task.on) ||
          threads.has(step.at.threadId)
        )
          return false;
        threads.add(step.at.threadId);
      } else if (attempt) return false;
    }
    if (run.budget && swarmSpend(run) > run.budget.limit) return false;
    return run.pool.every((member) => member.kind === "pi" || member.identity.access === run.access);
  },
);
export type SwarmView = decode.Of<typeof SwarmView>;

const status = oneOf(["running", "paused", "stopping", "stopped", "uncertain", "blocked", "done", "incomplete"]);
export const SwarmSummary = exact(struct({ runId: ProfileName, coordinator: ProfileName, status }));
export type SwarmSummary = decode.Of<typeof SwarmSummary>;
export function swarmStatus(run: SwarmView): SwarmSummary["status"] {
  const has = (kind: SwarmStep["kind"]) => run.jobs.some((j) => j.step.kind === kind);
  if (has("stopping")) return "stopping";
  if (has("uncertain")) return "uncertain";
  if (run.mode === "stopped")
    return run.publication?.kind === "sending" || run.publication?.kind === "checking" ? "stopping" : "stopped";
  if (run.target && run.jobs.every((j) => j.step.kind === "done")) {
    switch (run.publication?.kind) {
      case "confirmed":
        return "done";
      case "failed":
        return "incomplete";
      case "unconfirmed":
        return "uncertain";
      default:
        return run.mode;
    }
  }
  if (has("blocked")) return "blocked";
  if (!has("queued") && !has("working") && !has("waiting"))
    return has("failed") || has("stopped") ? "incomplete" : "done";
  return run.mode;
}

/** A suspended owner still permits a targeted stop (PRT-650). */
export const SwarmSuspension = exact(struct({ suspendedRunId: ProfileName }));
export type SwarmSuspension = decode.Of<typeof SwarmSuspension>;
export const SwarmControl = tagged("action", {
  extend: exact(struct({ action: oneOf(["extend"]), runId: ProfileName, revision: count, limit: SwarmAmount })),
  inspect: exact(struct({ action: oneOf(["inspect"]), runId: ProfileName })),
  steer: exact(
    struct({ action: oneOf(["steer"]), runId: ProfileName, taskId: ProfileName, revision: count, text: SwarmGoal }),
  ),
  pause: exact(struct({ runId: ProfileName, action: oneOf(["pause"]) })),
  resume: exact(struct({ runId: ProfileName, action: oneOf(["resume"]) })),
  stop: exact(struct({ runId: ProfileName, action: oneOf(["stop"]) })),
  stop_branch: exact(struct({ runId: ProfileName, action: oneOf(["stop_branch"]), taskId: ProfileName })),
});
export type SwarmControl = decode.Of<typeof SwarmControl>;
