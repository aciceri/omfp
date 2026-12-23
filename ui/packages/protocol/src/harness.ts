/** The public part of a native profile (DMN-1733). A label carries no permission or credential. */
import { decode } from "@omfp/core";

const { str, bool, oneOf, where, struct } = decode;
export const ProfileName = where(str, (value) => /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/.test(value));
export const HarnessKind = oneOf(["claude", "codex"]);
export const HarnessAccess = oneOf(["supervised", "full"]);
export const HarnessTools = oneOf(["native", "omfp"]);
export const HarnessIdentity = struct({
  id: ProfileName,
  kind: HarnessKind,
  node: ProfileName,
  account: ProfileName,
  access: HarnessAccess,
  tools: HarnessTools,
  checksLogin: bool,
});
export type HarnessIdentity = Readonly<decode.Of<typeof HarnessIdentity>>;
