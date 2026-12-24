/** DMN-1752. A peer can admit a numbered turn, report it or withdraw it. No arbitrary daemon calls. */
import { decode } from "@omfp/core";
import { Offer, ProfileName, SwarmVersion } from "@omfp/protocol";
import { Seat } from "./enrollment.ts";

const { exact, struct, oneOf, tagged, where, str, int } = decode;
const positive = where(int, (n) => n > 0 && Number.isSafeInteger(n));
export const Claim = exact(struct({ run: ProfileName, task: ProfileName, thread: ProfileName, attempt: positive }));
export type Claim = decode.Of<typeof Claim>;
const text = where(str, (s) => s.length <= 600_000 && s.trim().length > 0 && !s.includes("\0"));
const SendTurn = exact(struct({ action: oneOf(["send"]), ticket: Claim, grant: Offer, until: positive, text }));
export const Incoming = exact(struct({ source: ProfileName, project: ProfileName, channel: Offer, request: SendTurn }));
export type Incoming = decode.Of<typeof Incoming>;
export const Command = tagged("action", {
  offer: exact(struct({ action: oneOf(["offer"]) })),
  send: SendTurn,
  read: exact(struct({ action: oneOf(["read"]), ticket: Claim })),
  stop: exact(struct({ action: oneOf(["stop"]), ticket: Claim })),
});
export type Command = decode.Of<typeof Command>;
const empty = <K extends string>(kind: K) => exact(struct({ kind: oneOf([kind]) }));
export const Reply = tagged("kind", {
  seat: exact(struct({ kind: oneOf(["seat"]), seat: Seat, busy: decode.bool })),
  done: exact(struct({ kind: oneOf(["done"]), text: where(str, (s) => s.length <= 8192) })),
  busy: empty("busy"),
  declined: empty("declined"),
  missing: empty("missing"),
  working: empty("working"),
  stopping: empty("stopping"),
  stopped: empty("stopped"),
  failed: empty("failed"),
  uncertain: empty("uncertain"),
});
export type Reply = decode.Of<typeof Reply>;
const fields = { version: SwarmVersion, id: ProfileName };
export const RequestBody = exact(struct({ ...fields, source: ProfileName, project: ProfileName, command: Command }));
export const ResponseBody = exact(struct({ ...fields, reply: Reply }));
