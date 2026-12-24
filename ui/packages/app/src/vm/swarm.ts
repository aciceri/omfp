import { decode } from "@omfp/core";
import { SwarmPlan, SwarmSummary, SwarmTargets, SwarmView } from "@omfp/protocol";

export const readTargets = (value: unknown) => decode.decodeOrUndefined(SwarmTargets, value);
export const readSwarm = (value: unknown) => decode.decodeOrUndefined(SwarmView, value);
export const readPlan = (value: unknown) => decode.decodeOrUndefined(SwarmPlan, value);
export function swarmRequestId() {
  return [...crypto.getRandomValues(new Uint32Array(4))].map((n) => n.toString(16).padStart(8, "0")).join("");
}

export { swarmStatus } from "@omfp/protocol";

const runs = decode.exact(decode.struct({ runs: decode.bounded(SwarmSummary, 50) }));
export const readSwarmList = (raw: unknown) => decode.decodeOrUndefined(runs, raw)?.runs;
