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
export const Offer = where(str, (s) => /^[0-9a-f]{64}$/.test(s));
export const HarnessOption = struct({ identity: HarnessIdentity, offer: Offer });
export type HarnessOption = Readonly<decode.Of<typeof HarnessOption>>;
export const HarnessCatalog = struct({ profiles: where(decode.arrayOf(HarnessOption), (p) => p.length <= 64) });
export type HarnessCatalog = decode.Of<typeof HarnessCatalog>;
