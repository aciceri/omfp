/** The swarm controls read snapshots and limits through the same decoders as the daemon (UI-1732, UI-1738). */
import { CallError, effectUnknown } from "@omfp/client";
import { decode } from "@omfp/core";
import {
  HarnessIdentity,
  type HarnessOption,
  SwarmAmount,
  SwarmPlan,
  SwarmSummary,
  SwarmSuspension,
  SwarmTargets,
  SwarmView,
} from "@omfp/protocol";

/** Only a daemon suspension naming this run can offer recovery on a failed read (UI-1743). */
export function isSwarmSuspended(error: unknown, runId: string): boolean {
  if (!(error instanceof CallError) || error.failure.kind !== "daemon") return false;
  const { code, details } = error.failure.error;
  return code === "internal" && decode.decodeOrUndefined(SwarmSuspension, details)?.suspendedRunId === runId;
}
export const readTargets = (value: unknown) => decode.decodeOrUndefined(SwarmTargets, value);
/** Reject an otherwise valid receipt for a different workspace or run. */
export function readSwarm(value: unknown, scope?: Pick<SwarmView, "workspaceId" | "runId">) {
  const view = decode.decodeOrUndefined(SwarmView, value);
  return scope && (view?.workspaceId !== scope.workspaceId || view.runId !== scope.runId) ? undefined : view;
}

/** An idempotent retry may already have descendants. The initial tasks and selected accounts must still match. */
export function readStartedSwarm(value: unknown, request: SwarmPlan, options: readonly HarnessOption[]) {
  const view = readSwarm(value);
  const plan = readPlan(request);
  if (
    !view ||
    !plan ||
    view.received ||
    view.workspaceId !== plan.workspaceId ||
    view.access !== plan.access ||
    view.depth !== plan.depth ||
    view.slots !== plan.slots ||
    view.retries !== plan.retries ||
    view.repairOn !== plan.repairOn ||
    view.pool.length !== plan.pool.length
  )
    return;
  // Both readers construct these closed fields in declaration order.
  if (
    JSON.stringify(view.budget) !== JSON.stringify(plan.budget) ||
    JSON.stringify(view.target) !== JSON.stringify(plan.target) ||
    plan.tasks.some((task, i) => JSON.stringify(task) !== JSON.stringify(view.jobs[i]?.task))
  )
    return;
  const offered = new Map(options.map(({ offer, identity }) => [offer, identity]));
  if (offered.size !== options.length) return;
  for (const [i, { offer, name }] of plan.pool.entries()) {
    const member = view.pool[i];
    if (member?.name !== name) return;
    if (offer === "pi") {
      if (member.kind !== "pi") return;
    } else {
      const expected = decode.decodeOrUndefined(HarnessIdentity, offered.get(offer));
      if (!expected || member.kind !== "native" || JSON.stringify(member.identity) !== JSON.stringify(expected)) return;
    }
  }
  return view;
}
export const readPlan = (value: unknown) => decode.decodeOrUndefined(SwarmPlan, value);
/** A missing or malformed answer, or a store error after a possible write, leaves the run unconfirmed. */
export function swarmStartRefused(error: unknown): boolean {
  if (!(error instanceof CallError) || effectUnknown(error.failure)) return false;
  const f = error.failure;
  return f.kind === "daemon" ? f.error.code !== "internal" : f.kind !== "codec";
}
export function swarmRequestId() {
  return [...crypto.getRandomValues(new Uint32Array(4))].map((n) => n.toString(16).padStart(8, "0")).join("");
}

export function readSwarmAmount(input: string) {
  return /^\d{1,10}$/.test(input) ? decode.decodeOrUndefined(SwarmAmount, Number(input)) : undefined;
}
export { swarmSpend, swarmStatus } from "@omfp/protocol";

const runs = decode.exact(decode.struct({ runs: decode.bounded(SwarmSummary, 50) }));
export const readSwarmList = (raw: unknown) => decode.decodeOrUndefined(runs, raw)?.runs;
