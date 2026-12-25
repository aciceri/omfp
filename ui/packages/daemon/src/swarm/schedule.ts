/**
 * One bounded, durable scheduling decision. Only running or unresolved attempts hold capacity.
 * Child work starts after the parent yields. A returning parent takes its children's results in bounded
 * batches on its original thread. Only its accepted turn advances the delivery cursor (AGT-530..532).
 */
import {
  type Commit,
  priceFor,
  type SwarmJob,
  type SwarmMember,
  type SwarmPlan,
  type SwarmPosition,
  type SwarmReason,
  type SwarmStep,
  type SwarmTask,
  SwarmView,
  swarmSpend,
} from "@omfp/protocol";

export interface Capacity {
  readonly name: string;
  readonly node: string;
  readonly account: string;
  readonly slots: number;
  readonly nodeSlots: number;
  readonly retryAt?: number;
}
export type Usage = Pick<Capacity, "node" | "account">;

export type Ticket = Readonly<{
  runId: string;
  epoch: number;
  id: string;
  attempt: number;
  at: SwarmPosition;
  until: number;
}>;
export type Outcome =
  | { readonly kind: "done"; readonly text: string; readonly commit?: Commit }
  | { readonly kind: "refused"; readonly reason: "busy" | "grant" | "unavailable" }
  | { readonly kind: "uncertain" | "failed" | "blocked"; readonly reason: SwarmReason };

export function pending(task: SwarmTask): SwarmJob {
  return Object.freeze({ task, attempt: 0, refusals: 0, seen: 0, step: Object.freeze({ kind: "queued" }) });
}

export function begin(runId: string, plan: SwarmPlan, pool: readonly SwarmMember[]) {
  const { version, workspaceId, slots, depth, retries, access, tasks } = plan;
  return SwarmView({
    version,
    runId,
    workspaceId,
    slots,
    depth,
    retries,
    access,
    pool,
    ...(plan.target && { target: plan.target }),
    ...(plan.repairOn && { repairOn: plan.repairOn }),
    ...(plan.budget && { budget: plan.budget }),
    mode: "running",
    revision: 0,
    epoch: 1,
    jobs: tasks.map(pending),
  });
}

/** A snapshot can outlive a worker. Decode and freeze the whole bounded candidate before publication. */
export function change(run: SwarmView, jobs: readonly SwarmJob[], mode = run.mode) {
  return SwarmView({
    ...run,
    mode,
    jobs,
    revision: run.revision + 1,
    epoch: run.epoch + Number(mode === "stopped" && run.mode !== "stopped"),
  });
}
function replace(run: SwarmView, job: SwarmJob) {
  return change(
    run,
    run.jobs.map((j) => (j.task.id === job.task.id ? job : j)),
  );
}
export function terminal(step: SwarmStep) {
  return step.kind === "done" || step.kind === "failed" || step.kind === "stopped";
}
export function holds(step: SwarmStep) {
  return step.kind === "working" || step.kind === "uncertain" || step.kind === "stopping";
}
export function occupancy(run: SwarmView, seats: readonly Capacity[]): readonly Usage[] {
  return Object.freeze(
    run.jobs.flatMap(({ step }) => {
      if (!holds(step)) return [];
      const seat = seats.find((s) => s.name === step.at?.member);
      return seat ? [Object.freeze({ node: seat.node, account: seat.account })] : [];
    }),
  );
}

function children(run: SwarmView, id: string) {
  return run.jobs.filter((j) => j.task.parent === id);
}
export function inbox(run: SwarmView, id: string) {
  const job = run.jobs.find((j) => j.task.id === id);
  if (!job) return Object.freeze([]);
  const items = children(run, id);
  const through = job.step.kind === "working" ? job.step.through : batch(items, job.seen);
  return Object.freeze(
    items.slice(job.seen, through).map(({ task, step, commit }) =>
      Object.freeze({
        id: task.id,
        result: step.kind,
        ...(commit && { commit }),
        ...(step.kind === "done" && { text: step.text }),
        ...("reason" in step && { reason: step.reason }),
      }),
    ),
  );
}

function batch(items: readonly SwarmJob[], seen: number) {
  if (!items.every((j) => terminal(j.step))) return seen;
  // AGT-543. The peer encodes these reports inside a JSON string inside a 1 MiB envelope.
  // One code unit can take seven bytes there. Leave room for IDs, commits and owner guidance.
  let room = 16 * 8192;
  let through = seen;
  for (const { step } of items.slice(seen)) {
    if (step.kind === "done") room -= step.text.length;
    if (room < 0) break;
    through++;
  }
  return through;
}

export function pressure(seat: Capacity, load: readonly Usage[]) {
  let account = 0,
    node = 0;
  for (const entry of load) {
    if (entry.account === seat.account) account++;
    if (entry.node === seat.node) node++;
  }
  return Math.max(account / seat.slots, node / seat.nodeSlots);
}
type Decision =
  | { readonly run: SwarmView; readonly ticket: Ticket }
  | { readonly run: SwarmView; readonly ticket?: never };

export function decide(
  run: SwarmView,
  seats: readonly Capacity[],
  load: readonly Usage[],
  clock: { readonly threadId: string; readonly now: number; readonly until: number },
): Decision | undefined {
  if (run.mode !== "running" || clock.until <= clock.now || run.jobs.filter((j) => holds(j.step)).length >= run.slots)
    return;
  const byId = new Map(run.jobs.map((j) => [j.task.id, j]));
  const remaining = run.budget ? run.budget.limit - swarmSpend(run) : Infinity;
  const ready = seats
    .filter((s) => s.slots > 0 && s.nodeSlots > 0)
    .map((seat) => {
      const busy = (seat.retryAt ?? 0) > clock.now;
      return { seat, busy, used: busy ? 1 : pressure(seat, load) };
    })
    .sort((a, b) => a.used - b.used);
  for (const job of run.jobs) {
    const { task, step } = job;
    if (step.kind !== "queued" && step.kind !== "waiting") continue;
    if (task.parent && byId.get(task.parent)?.step.kind !== "waiting") continue;
    const prerequisites = (task.after ?? []).map((id) => byId.get(id)?.step);
    if (prerequisites.some((s) => !s || !terminal(s))) continue;
    if (prerequisites.some((s) => s?.kind !== "done")) return Object.freeze({ run: skip(run, job) });
    const dependents = children(run, task.id);
    // A predeclared subtree is launched only after its parent's first turn.
    if (step.kind === "waiting" && dependents.some((j) => !terminal(j.step))) continue;
    // A confirmed refusal before the first accepted turn leaves no conversation to move (AGT-540).
    const unstarted =
      step.kind === "queued" &&
      job.attempt === job.refusals &&
      ready.some(({ seat, busy }) => seat.name === step.at?.member && busy);
    const pinned = task.on ?? (unstarted ? undefined : step.at?.member);
    const choices = ready.filter(
      ({ seat }) => (!pinned || pinned === seat.name) && run.pool.some((p) => p.name === seat.name),
    );
    const eligible = choices.find(({ seat }) => priceFor(run.budget, seat.name) <= remaining);
    if (!eligible) {
      // A claim may still be refused before dispatch and release its reservation.
      if (choices.length && run.jobs.some((j) => j.step.kind === "working")) continue;
      const reason = choices.length ? "budget" : "grant";
      return Object.freeze({ run: replace(run, { ...job, step: { ...step, kind: "blocked", reason } }) });
    }
    if (eligible.used >= 1) continue;
    const at =
      step.at?.member === eligible.seat.name
        ? step.at
        : Object.freeze({ member: eligible.seat.name, threadId: clock.threadId });
    const attempt = job.attempt + 1,
      until = clock.until;
    const through = batch(dependents, job.seen);
    const next = replace(run, {
      ...job,
      attempt,
      step: { kind: "working", at, until, through, ...(job.note && { guided: true }) },
    });
    return Object.freeze({
      run: next,
      ticket: Object.freeze({ runId: run.runId, id: task.id, epoch: run.epoch, at, attempt, until }),
    });
  }
  return;
}

export function current(run: SwarmView, ticket: Ticket) {
  if (ticket.runId !== run.runId || ticket.epoch !== run.epoch) return;
  return run.jobs.find(
    ({ task, attempt, step }) =>
      task.id === ticket.id &&
      attempt === ticket.attempt &&
      step.kind === "working" &&
      step.until === ticket.until &&
      step.at.threadId === ticket.at.threadId &&
      step.at.member === ticket.at.member,
  );
}

/** Descendants that could never start cannot leave their ancestors waiting. */
function skip(run: SwarmView, failed: SwarmJob, cause?: SwarmStep) {
  const skipped = new Set([failed.task.id]);
  return change(
    run,
    run.jobs.map((j) => {
      if (j === failed && cause) return { ...j, step: cause };
      if (j.task.parent && skipped.has(j.task.parent)) skipped.add(j.task.id);
      if (!skipped.has(j.task.id) || terminal(j.step)) return j;
      return { ...j, step: { kind: "failed", reason: "dependency", ...(j.step.at && { at: j.step.at }) } };
    }),
  );
}

export function finish(run: SwarmView, ticket: Ticket, outcome: Outcome, now: number): SwarmView {
  const job = current(run, ticket);
  if (job?.step.kind !== "working") return run;
  const { at, through } = job.step;
  if (now >= ticket.until) outcome = { kind: "uncertain", reason: "expired" };
  if (outcome.kind === "refused") {
    const refusals = job.refusals + 1;
    const step: SwarmStep =
      outcome.reason === "busy" && refusals <= run.retries
        ? { kind: "queued", at }
        : { kind: "blocked", at, reason: outcome.reason };
    return replace(run, { ...job, refusals, step });
  }
  const { note, ...prior } = job;
  const queued = job.step.guided ? undefined : note;
  const consumed = { ...prior, seen: through, ...(queued && { note: queued }) };
  if (outcome.kind === "blocked" && outcome.reason === "question") {
    return replace(run, { ...consumed, step: queued ? { kind: "queued", at } : { ...outcome, at } });
  }
  if (outcome.kind === "done") {
    const step: SwarmStep =
      children(run, ticket.id).length > through
        ? { kind: "waiting", at }
        : queued
          ? { kind: "queued", at }
          : { kind: "done", at, text: outcome.text.slice(0, 8192) };
    if (job.task.role && !outcome.commit) return skip(run, job, { kind: "failed", reason: "failed", at });
    return replace(run, { ...consumed, step, ...(outcome.commit && { commit: outcome.commit }) });
  }
  const step = { ...outcome, at };
  return outcome.kind === "failed" ? skip(run, job, step) : replace(run, { ...job, step });
}
