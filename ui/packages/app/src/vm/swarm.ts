/** The swarm controls read snapshots and limits through the same decoders as the daemon (UI-1732, UI-1738). */
import { CallError } from "@omfp/client";
import { decode } from "@omfp/core";
import { SwarmAmount, SwarmPlan, SwarmSummary, SwarmSuspension, SwarmTargets, SwarmView } from "@omfp/protocol";

/** Only a daemon suspension naming this run can offer recovery on a failed read (UI-1743). */
export function isSwarmSuspended(error: unknown, runId: string): boolean {
  if (!(error instanceof CallError) || error.failure.kind !== "daemon") return false;
  const { code, details } = error.failure.error;
  return code === "internal" && decode.decodeOrUndefined(SwarmSuspension, details)?.suspendedRunId === runId;
}
export const readTargets = (value: unknown) => decode.decodeOrUndefined(SwarmTargets, value);
export const readSwarm = (value: unknown) => decode.decodeOrUndefined(SwarmView, value);
export const readPlan = (value: unknown) => decode.decodeOrUndefined(SwarmPlan, value);
export function swarmRequestId() {
  return [...crypto.getRandomValues(new Uint32Array(4))].map((n) => n.toString(16).padStart(8, "0")).join("");
}

export function readSwarmAmount(input: string) {
  return /^\d{1,10}$/.test(input) ? decode.decodeOrUndefined(SwarmAmount, Number(input)) : undefined;
}
export { swarmSpend, swarmStatus } from "@omfp/protocol";

const runs = decode.exact(decode.struct({ runs: decode.bounded(SwarmSummary, 50) }));
export const readSwarmList = (raw: unknown) => decode.decodeOrUndefined(runs, raw)?.runs;
