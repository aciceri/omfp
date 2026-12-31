/** DMN-1756. Only a fresh claim can send. After a lost reply or restart the only permitted
 * operation is reading that claim. Stop has its own persistent retry path in Dispatcher. */
import { decode } from "@omfp/core";
import type { Commit } from "@omfp/protocol";
import type { Permit } from "../agent/tasks.ts";
import type { Clock } from "../features/jobs/clock.ts";
import { RpcFailure } from "../rpc.ts";
import type { Outcome } from "../swarm/schedule.ts";
import { exchange } from "./channel.ts";
import { accepts } from "./enrollment.ts";
import type { Route } from "./pool.ts";
import { type Checkout, type Claim, Command, matches, type Reply } from "./protocol.ts";

interface Turn {
  readonly route: Route;
  readonly ticket: Claim;
  readonly permit: Pick<Permit, "current" | "signal">;
  readonly clock: Clock;
  readonly until: number;
  readonly transfer?: { readonly checkout: Checkout; share(): Promise<void>; take(commit: Commit): Promise<void> };
}
export type RemoteTurn = Turn &
  ({ readonly mode: "observe" } | { readonly mode: "start"; readonly grant: string; readonly prompt: () => string });
function wait(clock: Clock, signal: AbortSignal, at: number) {
  return new Promise<void>((resolve) => {
    function end() {
      signal.removeEventListener("abort", end);
      cancel();
      resolve();
    }
    const cancel = clock.at(at, end);
    signal.addEventListener("abort", end, { once: true });
    if (signal.aborted) end();
  });
}

const uncertain = Object.freeze({ kind: "uncertain", reason: "interrupted" } as const);
const grant = Object.freeze({ kind: "refused", reason: "grant" } as const);
export async function remoteTurn(turn: RemoteTurn, request = exchange): Promise<Outcome> {
  const {
    route: { source, rule },
    ticket,
    permit,
    clock,
    until,
  } = turn;
  const { signal } = permit;
  const valid = () => !signal.aborted && clock.now() < until && permit.current();
  const ask = async (command: Command) => {
    try {
      return await request(rule, source, command, signal);
    } catch (error) {
      if (!(error instanceof RpcFailure) || error.code !== "conflict") throw error;
      return;
    }
  };

  let reply: Reply | undefined;
  if (turn.mode === "start") {
    if (!valid()) return grant;
    const offer = await ask({ action: "offer" });
    if (!offer) return { kind: "refused", reason: "unavailable" };
    if (offer.kind !== "seat" || !accepts(rule, offer.seat) || offer.seat.revision !== turn.grant || !valid())
      return grant;
    if (turn.transfer && (!offer.seat.staging || !rule.staging)) return grant;
    if (offer.busy) return { kind: "refused", reason: "busy" };
    const send = decode.decodeOrUndefined(Command, {
      action: "send",
      grant: turn.grant,
      ticket,
      until,
      text: turn.prompt(),
      ...(turn.transfer && { checkout: turn.transfer.checkout }),
    });
    if (!send) return { kind: "failed", reason: "failed" };
    await turn.transfer?.share();
    if (!valid()) return grant;
    try {
      reply = await ask(send);
    } catch (error) {
      if (error instanceof RpcFailure && error.code === "limit_reached") return { kind: "failed", reason: "failed" };
      throw error;
    }
    if (reply?.kind === "busy") return { kind: "refused", reason: "busy" };
    if (reply?.kind === "declined") return grant;
  } else if (valid()) reply = await ask({ action: "read", ticket });
  let backoff = 250;
  let missing = 0;
  while (valid()) {
    switch (reply?.kind) {
      case "done":
        if (!matches(turn.transfer?.checkout, reply.commit)) return uncertain;
        if (reply.commit) await turn.transfer?.take(reply.commit);
        return valid() ? reply : uncertain;
      case "failed":
        return { kind: "failed", reason: "failed" };
      case "stopped":
        return { kind: "failed", reason: "stopped" };
      case "missing":
        if (++missing >= 3) return uncertain;
        break;
      case "working":
      case "stopping":
        missing = 0;
        break;
      case undefined:
        break;
      default:
        return uncertain;
    }
    await wait(clock, signal, Math.min(until, clock.now() + backoff));
    if (!valid()) break;
    backoff = Math.min(reply ? 2000 : 10000, backoff * 2);
    reply = await ask({ action: "read", ticket });
  }
  return uncertain;
}
