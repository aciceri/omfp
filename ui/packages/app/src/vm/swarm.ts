/** The swarm controls read snapshots and limits through the same decoders as the daemon (UI-1732, UI-1738). */
import { decode } from "@omfp/core";
import { SwarmAmount, SwarmPlan, SwarmSummary, SwarmTargets, SwarmView } from "@omfp/protocol";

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
