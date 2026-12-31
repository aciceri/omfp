/**
 * The single writer for a daemon's open runs (DMN-1741). Every change is synchronous through the
 * SQLite comparison. Only then may a port send, interrupt or resume observing an attempt.
 */
import type {
  SwarmControl,
  SwarmDelegation,
  SwarmPlan,
  SwarmPosition,
  SwarmSuspension,
  SwarmView,
} from "@omfp/protocol";
import type { Permit } from "../agent/tasks.ts";
import type { Clock } from "../features/jobs/clock.ts";
import { ulid } from "../kernel/ids.ts";
import type { Incoming } from "../peer/protocol.ts";
import { RpcFailure } from "../rpc.ts";
import { type Delivery, type Enrollment, open, type Receipt, type RunBook, runLimit } from "./book.ts";
import { acknowledgeStop, control, delegate, recover } from "./control.ts";
import { type OpenIntegration, Outbox } from "./outbox.ts";
import {
  type Capacity,
  change,
  current,
  decide,
  finish,
  type Outcome,
  occupancy,
  pressure,
  type Ticket,
  type Usage,
} from "./schedule.ts";

export interface Fleet {
  available(receipt: Receipt): readonly Capacity[];
  otherUsage(): readonly Usage[];
  readonly integration?: OpenIntegration;
  run(receipt: Receipt, ticket: Ticket, permit: Permit, observe: boolean): Promise<Outcome>;
  halt(receipt: Receipt, at: SwarmPosition, attempt: number): Promise<boolean>;
}
export const lease = 30 * 60_000;
const remote = (receipt: Receipt, member: string) =>
  receipt.bindings.some((p) => p.name === member && p.peer !== undefined);

export class Dispatcher {
  readonly #outbox: Outbox;
  readonly #open = new Map<string, Receipt>();
  readonly #suspended = new Set<string>();
  readonly #live = new Map<string, { ticket: Ticket; permit: Permit; withdraw: () => void }>();
  readonly #halting = new Set<string>();
  #recheck: (() => void) | undefined;
  #backoff = 2_000;
  #pending = false;
  #closed = false;
  constructor(
    private readonly book: RunBook,
    private readonly fleet: Fleet,
    private readonly clock: Clock,
    private readonly report: (cause: unknown) => void,
  ) {
    this.#outbox = new Outbox(
      fleet.integration,
      (id) => (this.#suspended.has(id) ? undefined : this.#open.get(id)),
      (entry, view) => {
        try {
          this.#save(entry, view);
        } catch (cause) {
          this.#suspend(view.runId);
          throw cause;
        }
      },
      () => this.wake(),
      report,
    );
    for (const entry of book.active()) {
      const receipt = book.save(
        entry,
        recover(entry.view, (m) => remote(entry, m)),
      );
      this.#open.set(receipt.view.runId, receipt);
    }
    queueMicrotask(() => {
      if (this.#closed) return;
      for (const entry of [...this.#open.values()]) {
        this.#interrupt(entry);
        const { runId, epoch } = entry.view;
        for (const { task, step, attempt } of entry.view.jobs) {
          if (step.kind === "working")
            this.#launch(entry, { runId, epoch, id: task.id, at: step.at, until: step.until, attempt }, true);
        }
      }
      this.wake();
    });
  }

  #requireOwner(runId: string) {
    if (this.#suspended.has(runId))
      throw new RpcFailure(
        "internal",
        "This run is suspended because its last result could not be recorded. An action may have completed. Restore storage and stop the run or restart the daemon to inspect it.",
        Object.freeze({ suspendedRunId: runId } satisfies SwarmSuspension),
      );
  }
  read(runId: string) {
    this.#requireOwner(runId);
    return this.book.get(runId).view;
  }

  busy(seat: Capacity) {
    const used = [...this.fleet.otherUsage()];
    for (const entry of this.#open.values()) used.push(...occupancy(entry.view, this.fleet.available(entry)));
    return this.#closed || this.#open.size >= runLimit || pressure(seat, used) >= 1;
  }
  follow(entry: Receipt, incoming: Incoming) {
    this.#requireOwner(entry.view.runId);
    const job = entry.view.jobs[0];
    if (
      !entry.incoming ||
      job?.step.kind !== "done" ||
      entry.view.mode !== "running" ||
      this.#open.size >= runLimit ||
      this.#closed
    )
      throw new RpcFailure(
        "conflict",
        "Only a completed remote turn can continue. No new turn was queued. Inspect the original assignment.",
      );
    const view = change(entry.view, [{ ...job, step: { kind: "queued", at: job.step.at } }]);
    this.#save(entry, view, incoming);
    this.wake();
    return view;
  }
  start(plan: SwarmPlan, enroll: () => readonly Enrollment[], grant?: () => Delivery, incoming?: Incoming) {
    const receipt = this.book.start(plan, enroll, grant, incoming);
    this.#requireOwner(receipt.view.runId);
    if (open(receipt.view)) this.#open.set(receipt.view.runId, receipt);
    this.wake();
    return receipt.view;
  }

  control(command: SwarmControl) {
    if (command.action !== "stop") this.#requireOwner(command.runId);
    // The last acknowledgement can be lost after a successful commit. Stop must use the durable revision.
    const before = this.#suspended.has(command.runId)
      ? this.book.get(command.runId)
      : (this.#open.get(command.runId) ?? this.book.get(command.runId));
    const after = this.#save(before, control(before.view, command));
    if (command.action === "stop") {
      this.#suspended.delete(command.runId);
      this.#outbox.stop(after);
    }
    this.#interrupt(after);
    this.wake();
    return after.view;
  }

  #delegate(ticket: Ticket, input: SwarmDelegation) {
    const live = this.#live.get(ticket.at.threadId);
    const entry = live && this.#open.get(live.ticket.runId);
    if (live?.ticket !== ticket || !live.permit.current() || !entry)
      throw new RpcFailure(
        "unauthorized",
        "Only a live swarm member may delegate. Nothing was added. Check the current run.",
      );
    const after = delegate(entry.view, live.ticket, input, this.clock.now());
    this.#save(entry, after);
    return Object.freeze(input.tasks.map((t) => t.id));
  }

  #save(previous: Receipt, view: SwarmView, incoming = previous.incoming) {
    const next = this.book.save(previous, view, incoming);
    // Rotate after progress. Every runnable swarm gets a turn before this one takes another slot.
    this.#open.delete(view.runId);
    if (open(view)) this.#open.set(view.runId, next);
    return next;
  }

  wake() {
    if (this.#closed || this.#pending || !this.#open.size) return;
    this.#pending = true;
    queueMicrotask(() => {
      this.#pending = false;
      if (this.#closed) return;
      try {
        this.#dispatch();
      } catch (cause) {
        this.report(cause);
      }
    });
  }

  #expiry: (() => void) | undefined;
  #dispatch() {
    this.#expiry?.();
    this.#expiry = undefined;
    let earliest = Infinity;
    const pool = new Map<Receipt, readonly Capacity[]>();
    const load = [...this.fleet.otherUsage()];
    for (const entry of this.#open.values()) {
      const suspended = this.#suspended.has(entry.view.runId);
      if (!suspended && this.#outbox.consider(entry)) continue;
      const seats = this.fleet.available(entry);
      if (!suspended) pool.set(entry, seats);
      load.push(...occupancy(entry.view, seats));
    }
    for (const [entry, seats] of pool) {
      const now = this.clock.now();
      const until = Math.min(entry.incoming?.request.until ?? Infinity, now + lease);
      for (const seat of seats) if (seat.retryAt && seat.retryAt > now) earliest = Math.min(earliest, seat.retryAt);
      if (entry.incoming && entry.view.jobs[0]?.step.kind === "queued") {
        if (until <= now) {
          this.control({ action: "stop", runId: entry.view.runId });
          return;
        }
        earliest = Math.min(earliest, until);
      }
      const next = decide(entry.view, seats, load, { threadId: ulid(), now, until });
      if (!next) continue;
      const issued = this.#save(entry, next.run);
      if (next.ticket) this.#launch(issued, next.ticket, false);
      this.wake();
      return;
    }
    if (Number.isFinite(earliest)) this.#expiry = this.clock.at(earliest, () => this.wake());
  }

  #launch(entry: Receipt, ticket: Ticket, observe: boolean) {
    const { at, runId, until } = ticket;
    const controller = new AbortController();
    const permit = Object.freeze({
      signal: controller.signal,
      pool: Object.freeze(entry.view.pool.map((p) => p.name)),
      delegate: (input: SwarmDelegation) => this.#delegate(ticket, input),
      pending: () => {
        const run = this.#open.get(runId)?.view;
        const step = run && current(run, ticket)?.step;
        if (!run || step?.kind !== "working" || controller.signal.aborted) return Object.freeze([]);
        return Object.freeze(
          run.jobs
            .filter((job) => job.task.parent === ticket.id)
            .slice(step.through)
            .map((job) => job.task.id),
        );
      },
      current: () => {
        const latest = this.#open.get(runId);
        if (!latest || controller.signal.aborted || this.clock.now() >= until || !current(latest.view, ticket))
          return false;
        return this.fleet.available(latest).some((s) => s.name === at.member && s.slots > 0 && s.nodeSlots > 0);
      },
    });
    const settle = (reply: Outcome) => {
      if (this.#live.get(at.threadId)?.ticket !== ticket) return;
      const receipt = this.#open.get(runId);
      this.#live.delete(at.threadId);
      cancel();
      if (receipt && !this.#closed) this.#record(receipt, ticket, permit, reply);
      controller.abort();
      this.wake();
    };
    const cancel = this.clock.at(until, () => settle({ kind: "uncertain", reason: "expired" }));
    this.#live.set(at.threadId, {
      ticket,
      permit,
      withdraw: () => {
        cancel();
        controller.abort();
      },
    });
    Promise.try(() => this.fleet.run(entry, ticket, permit, observe)).then(settle, (cause) => {
      if (!controller.signal.aborted) this.report(cause);
      settle({ kind: "uncertain", reason: "interrupted" });
    });
  }

  #record(receipt: Receipt, ticket: Ticket, permit: Permit, reply: Outcome) {
    const record = (outcome: Outcome) => this.#save(receipt, finish(receipt.view, ticket, outcome, this.clock.now()));
    try {
      record(reply.kind === "done" && !permit.current() ? { kind: "uncertain", reason: "grant" } : reply);
    } catch (cause) {
      // The same revision guards both writes. A lost acknowledgement cannot overwrite a committed result.
      try {
        record({ kind: "uncertain", reason: "interrupted" });
      } catch (fallback) {
        this.#suspend(ticket.runId);
        this.report(
          new AggregateError(
            [cause, fallback],
            "Swarm settlement and its recovery both failed. Dispatch is suspended until Stop or a fresh owner reads the store.",
          ),
        );
        return;
      }
      this.report(cause);
    }
  }

  #suspend(runId: string) {
    this.#suspended.add(runId);
    for (const [thread, active] of this.#live) {
      if (active.ticket.runId !== runId) continue;
      this.#live.delete(thread);
      active.withdraw();
    }
  }

  #interrupt(entry: Receipt) {
    const { runId, jobs } = entry.view;
    for (const { step, attempt } of jobs) {
      if (step.kind !== "stopping") continue;
      const { threadId } = step.at;
      if (this.#halting.has(threadId)) continue;
      this.#live.get(threadId)?.withdraw();
      this.#live.delete(threadId);
      this.#halting.add(threadId);
      Promise.try(() => this.fleet.halt(entry, step.at, attempt))
        .then((confirmed) => {
          if (this.#closed || !confirmed) return;
          this.#backoff = 2_000;
          const latest = this.#open.get(runId);
          if (latest) this.#save(latest, acknowledgeStop(latest.view, threadId, attempt));
          this.wake();
        })
        .catch(this.report)
        .finally(() => {
          this.#halting.delete(threadId);
          if (
            this.#closed ||
            this.#recheck ||
            !this.#open.get(runId)?.view.jobs.some((j) => j.step.kind === "stopping")
          )
            return;
          this.#recheck = this.clock.at(this.clock.now() + this.#backoff, () => {
            this.#recheck = undefined;
            this.#backoff = Math.min(60_000, this.#backoff * 2);
            for (const active of this.#open.values()) this.#interrupt(active);
          });
        });
    }
  }

  close() {
    this.#closed = true;
    this.#expiry?.();
    this.#outbox.close();
    this.#recheck?.();
    for (const live of this.#live.values()) live.withdraw();
    this.#live.clear();
  }
}
