/** PRT-642. A full nonzero object name is safe as a Git argument. Only the repository can establish its type and history. */
import { decode } from "@omfp/core";
import { Offer, ProfileName } from "./harness.ts";

const { exact, oneOf, struct, tagged, where } = decode;
declare const oid: unique symbol;
export type Commit = string & { readonly [oid]: true };
export const Commit: decode.Decoder<Commit> = (raw) => {
  const id = decode.str(raw);
  return /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(id) && !/^0+$/.test(id) ? (id as Commit) : decode.fail();
};
/** PRT-651. A failed candidate is evidence for one correction, never an approved push. */
const inputs = { from: Commit, patches: decode.bounded(Commit, 32, 1) };
export const SwarmRepair = where(
  tagged("kind", {
    conflict: exact(struct({ kind: oneOf(["conflict"]), ...inputs })),
    checks: exact(struct({ kind: oneOf(["checks"]), ...inputs, candidate: Commit })),
  }),
  (fault) =>
    fault.patches.every((p) => p.length === fault.from.length) &&
    (fault.kind === "conflict" || (fault.candidate !== fault.from && fault.candidate.length === fault.from.length)),
);
export type SwarmRepair = decode.Of<typeof SwarmRepair>;

const pair = { from: Commit, commit: Commit };
function distinct({ from, commit }: { readonly from: Commit; readonly commit: Commit }) {
  return from !== commit && from.length === commit.length;
}
export const Tested = where(exact(struct(pair)), distinct);
export type Tested = decode.Of<typeof Tested>;
const sent = <K extends "sending" | "confirmed" | "unconfirmed">(kind: K) =>
  where(exact(struct({ kind: oneOf([kind]), ...pair })), distinct);
export const Publication = tagged("kind", {
  checking: exact(struct({ kind: oneOf(["checking"]) })),
  sending: sent("sending"),
  confirmed: sent("confirmed"),
  unconfirmed: sent("unconfirmed"),
  failed: exact(
    struct({
      kind: oneOf(["failed"]),
      reason: oneOf(["stopped", "checks", "moved", "review", "conflict", "git", "grant", "interrupted"]),
    }),
  ),
});
export type Publication = decode.Of<typeof Publication>;

const branch = where(
  decode.str,
  (s) =>
    s.length <= 200 &&
    s
      .split("/")
      .every(
        (p) => /^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(p) && !p.includes("..") && !p.endsWith(".") && !p.endsWith(".lock"),
      ),
);
export const GitBranch = branch;
export const SwarmTarget = exact(struct({ name: ProfileName, branch, suite: ProfileName, base: Commit, offer: Offer }));
export type SwarmTarget = decode.Of<typeof SwarmTarget>;
export const SwarmTargets = decode.bounded(SwarmTarget, 8);
