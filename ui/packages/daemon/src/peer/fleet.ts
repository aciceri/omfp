/** DMN-1757. A remote assignment uses the same slot, claim and stop protocol as a local one.
 * The peer owns the actual thread and session. The source keeps only a logical address. */
import type { Clock } from "../features/jobs/clock.ts";
import { RpcFailure } from "../rpc.ts";
import type { Receipt } from "../swarm/book.ts";
import type { Checkouts } from "../swarm/checkout.ts";
import type { Fleet } from "../swarm/dispatch.ts";
import { message } from "../swarm/message.ts";
import { exchange } from "./channel.ts";
import { accepts } from "./enrollment.ts";
import type { Peers } from "./pool.ts";
import { remoteTurn } from "./turn.ts";

export function withPeers(local: Fleet, peers: Peers, copies: Checkouts, clock: Clock): Fleet {
  function routes(entry: Receipt) {
    const cwd = copies.workspace(entry.view.workspaceId);
    if (cwd) {
      try {
        return peers.routes(cwd);
      } catch (error) {
        if (!(error instanceof RpcFailure)) throw error;
      }
    }
    return [];
  }
  return {
    ...local,
    available(entry) {
      const seats = local.available(entry);
      if (!copies.permitted(entry)) return Object.freeze(seats.map((s) => Object.freeze({ ...s, slots: 0 })));
      if (!entry.bindings.some((b) => b.peer)) return seats;
      const rules = new Map(routes(entry).map(({ key, rule }) => [key, rule]));
      return Object.freeze(
        seats.map((s, i) => {
          const peer = entry.bindings[i]?.peer;
          if (!peer || (entry.delivery && !peer.staging)) return s;
          const rule = rules.get(peer.key);
          const member = entry.view.pool[i];
          if (!rule || member?.kind !== "native" || !accepts(rule, member)) return s;
          return Object.freeze({
            ...s,
            slots: peer.slots,
            nodeSlots: peer.nodeSlots,
            retryAt: peers.retryAt(peer.key),
          });
        }),
      );
    },
    async run(entry, claim, permit, observe) {
      const {
        at: { member, threadId: thread },
        runId: run,
        id: task,
        attempt,
        until,
      } = claim;
      const pin = entry.bindings.find((b) => b.name === member);
      if (!pin?.peer) return local.run(entry, claim, permit, observe);
      const route = routes(entry).find((r) => r.key === pin.peer?.key);
      const transfer =
        entry.delivery && route?.rule.staging && pin.peer.staging
          ? copies.transfer(entry, claim, permit, route.rule.staging)
          : undefined;
      if (!route || !pin.revision || (entry.delivery && !transfer))
        return observe ? { kind: "uncertain", reason: "grant" } : { kind: "refused", reason: "grant" };
      const args = {
        route,
        ticket: { run, thread, task, attempt },
        permit,
        clock,
        until,
        ...(transfer && { transfer }),
      };
      const outcome = await remoteTurn(
        observe
          ? { ...args, mode: "observe" }
          : { ...args, mode: "start", grant: pin.revision, prompt: () => message(entry.view, claim) },
      );
      if (outcome.kind === "refused" && outcome.reason === "busy") peers.defer(route.key);
      return outcome;
    },
    async halt(entry, at, attempt) {
      const pin = entry.bindings.find((b) => b.name === at.member);
      if (!pin?.peer) return local.halt(entry, at, attempt);
      const route = routes(entry).find((r) => r.key === pin.peer?.key);
      const job = entry.view.jobs.find((j) => j.step.at?.threadId === at.threadId);
      if (!route || !job || job.attempt !== attempt) return false;
      const ticket = { run: entry.view.runId, thread: at.threadId, task: job.task.id, attempt };
      try {
        const reply = await exchange(route.rule, route.source, { action: "stop", ticket });
        return reply.kind === "stopped";
      } catch (error) {
        if (!(error instanceof RpcFailure)) throw error;
        return false;
      }
    },
  };
}
