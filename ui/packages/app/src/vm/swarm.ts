import { decode } from "@omfp/core";
import { SwarmPlan, SwarmView } from "@omfp/protocol";

export const readSwarm = (value: unknown) => decode.decodeOrUndefined(SwarmView, value);
export const readPlan = (value: unknown) => decode.decodeOrUndefined(SwarmPlan, value);
export function swarmRequestId() {
  return [...crypto.getRandomValues(new Uint32Array(4))].map((n) => n.toString(16).padStart(8, "0")).join("");
}
