/** UI-1755, UI-1756. A fragment only selects a record on the other origin after its own login. */
import { decode } from "@omfp/core";
import { HandoffId, HandoffIndex, HandoffRef, MachineOrigin } from "@omfp/protocol";

export function pairedChats(raw: unknown) {
  const result = decode.decodeOrUndefined(HandoffIndex, raw);
  if (result && new Set(result.targets.map((t) => t.offer)).size === result.targets.length) return result;
  return undefined;
}
export function handoffAddress(origin: string, id: string) {
  return `${MachineOrigin(origin)}/#handoff=${HandoffId(id)}`;
}
export function receivedHandoff(value: unknown, id: string) {
  return decode.decodeOrUndefined(HandoffRef, value)?.id === id;
}
