/** A stored account choice is an identity plus a revision, never launch authority (DMN-1733, ARC-014). */
import { decode } from "@omfp/core";
import { HarnessIdentity } from "@omfp/protocol";
import { RpcFailure } from "../rpc.ts";

const { exact, str, struct, where } = decode;
const binding = exact(
  struct({
    version: (raw: unknown): 1 => (raw === 1 ? raw : decode.fail()),
    identity: exact(HarnessIdentity),
    revision: where(str, (s) => /^[0-9a-f]{64}$/.test(s)),
  }),
);
export type Binding = decode.Of<typeof binding>;

export function readBinding(serialized: string): Binding {
  function unreadable(reason: string): never {
    throw new RpcFailure(
      "internal",
      `A saved thread has an unreadable account binding. ${reason} No agent can resume it. Restore the thread database or open it with a compatible daemon.`,
    );
  }
  if (serialized.length > 2048) unreadable("The binding exceeds 2048 characters.");
  let data: unknown;
  try {
    data = JSON.parse(serialized);
  } catch {
    return unreadable("Expected a JSON record.");
  }
  return decode.decodeOrUndefined(binding, data) ?? unreadable("Expected a version 1 profile and its revision.");
}
