/** PRT-642. A full nonzero object name is safe as a Git argument. Only the repository can establish its type and history. */
import { decode } from "@omfp/core";

const { exact, oneOf, struct, tagged, where } = decode;
declare const oid: unique symbol;
export type Commit = string & { readonly [oid]: true };
export const Commit: decode.Decoder<Commit> = (raw) => {
  const id = decode.str(raw);
  return /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(id) && !/^0+$/.test(id) ? (id as Commit) : decode.fail();
};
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
