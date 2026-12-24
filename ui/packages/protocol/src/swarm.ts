/** A task can wait for an earlier sibling, never an ancestor that is waiting for it (PRT-640). */
import { decode } from "@omfp/core";
import { HarnessAccess, HarnessIdentity, Offer, ProfileName } from "./harness.ts";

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
  after: optional(bounded(ProfileName, 16)),
};
export const SwarmTask = exact(struct({ ...fields, parent: optional(ProfileName) }));
export const SwarmDelegation = exact(struct({ tasks: bounded(exact(struct(fields)), 16, 1) }));
export type SwarmDelegation = decode.Of<typeof SwarmDelegation>;
export type SwarmTask = decode.Of<typeof SwarmTask>;
const seat = exact(struct({ name: ProfileName, offer: (raw: unknown) => (raw === "pi" ? "pi" : Offer(raw)) }));

/** A single pass proves one tree with a topological order, including the implicit wait for all children. */
export function validTasks(
  tasks: readonly SwarmTask[],
  depth: number,
  pool: readonly { readonly name: string }[],
): boolean {
  const names = new Set(pool.map((p) => p.name));
  if (names.size !== pool.length || tasks.length === 0 || tasks.length > 64) return false;
  const levels = new Map<string, { parent: string | undefined; level: number }>();
  for (const { id, parent, on, after = [] } of tasks) {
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
      pool: bounded(seat, 32, 1),
      tasks: bounded(SwarmTask, 64, 1),
    }),
  ),
  ({ tasks, depth, pool }) => new Set(pool.map((p) => p.offer)).size === pool.length && validTasks(tasks, depth, pool),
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
  struct({ task: SwarmTask, attempt: count, refusals: count, seen: count, step, note: optional(SwarmGoal) }),
);
export type SwarmJob = decode.Of<typeof job>;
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
      revision: count,
      epoch: count,
      mode: oneOf(["running", "paused", "stopped"]),
      pool: bounded(SwarmMember, 32, 1),
      jobs: bounded(job, 64, 1),
    }),
  ),
  (run) => {
    if (
      !validTasks(
        run.jobs.map((j) => j.task),
        run.depth,
        run.pool,
      )
    )
      return false;
    const members = new Set(run.pool.map((p) => p.name));
    const threads = new Set<string>();
    const children = new Map<string, number>();
    for (const { task } of run.jobs) if (task.parent) children.set(task.parent, (children.get(task.parent) ?? 0) + 1);
    for (const { task, attempt, refusals, seen, step, note } of run.jobs) {
      const n = children.get(task.id) ?? 0;
      if (run.mode === "stopped" && !["done", "failed", "stopped", "stopping"].includes(step.kind)) return false;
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
  if (run.mode === "stopped") return "stopped";
  if (has("blocked")) return "blocked";
  if (!has("queued") && !has("working") && !has("waiting"))
    return has("failed") || has("stopped") ? "incomplete" : "done";
  return run.mode;
}

export const SwarmControl = tagged("action", {
  steer: exact(
    struct({ action: oneOf(["steer"]), runId: ProfileName, taskId: ProfileName, revision: count, text: SwarmGoal }),
  ),
  pause: exact(struct({ runId: ProfileName, action: oneOf(["pause"]) })),
  resume: exact(struct({ runId: ProfileName, action: oneOf(["resume"]) })),
  stop: exact(struct({ runId: ProfileName, action: oneOf(["stop"]) })),
  stop_branch: exact(struct({ runId: ProfileName, action: oneOf(["stop_branch"]), taskId: ProfileName })),
});
export type SwarmControl = decode.Of<typeof SwarmControl>;
