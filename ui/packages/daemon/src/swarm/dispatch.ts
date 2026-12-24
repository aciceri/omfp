/**
 * The single writer for a daemon's open runs (DMN-1741). Every change is synchronous through the
 * SQLite comparison. Only then may a port send, interrupt or resume observing an attempt.
 */
import type { SwarmControl, SwarmDelegation, SwarmPlan, SwarmPosition, SwarmView } from "@omfp/protocol";
import type { Permit } from "../agent/tasks.ts";
import type { Clock } from "../features/jobs/clock.ts";
import { ulid } from "../kernel/ids.ts";
import { RpcFailure } from "../rpc.ts";
import { type Delivery, type Enrollment, open, type Receipt, type RunBook } from "./book.ts";
import { acknowledgeStop, control, delegate, recover } from "./control.ts";
import { type OpenIntegration, Outbox } from "./outbox.ts";
import {
  type Capacity,
  current,
  decide,
  finish,
  type Outcome,
  occupancy,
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
const lease = 30 * 60_000;
const remote = (receipt: Receipt, member: string) =>
  receipt.bindings.some((p) => p.name === member && p.peer !== undefined);

export class Dispatcher {
  readonly #outbox: Outbox;
  readonly #open = new Map<string, Receipt>();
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
      (id) => this.#open.get(id),
      (entry, view) => this.#save(entry, view),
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

  start(plan: SwarmPlan, enroll: () => readonly Enrollment[], grant?: () => Delivery) {
    const receipt = this.book.start(plan, enroll, grant);
    if (open(receipt.view)) this.#open.set(receipt.view.runId, receipt);
    this.wake();
    return receipt.view;
  }

  control(command: SwarmControl) {
    const before = this.#open.get(command.runId) ?? this.book.get(command.runId);
    const after = this.#save(before, control(before.view, command));
    if (command.action === "stop") this.#outbox.stop(after);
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

  #save(previous: Receipt, view: SwarmView) {
    const next = this.book.save(previous, view);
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

  #dispatch() {
    const pool = new Map<Receipt, readonly Capacity[]>();
    const load = [...this.fleet.otherUsage()];
    for (const entry of this.#open.values()) {
      if (this.#outbox.consider(entry)) continue;
      const seats = this.fleet.available(entry);
      pool.set(entry, seats);
      load.push(...occupancy(entry.view, seats));
    }
    for (const [entry, seats] of pool) {
      const now = this.clock.now();
      const next = decide(entry.view, seats, load, { threadId: ulid(), now, until: now + lease });
      if (!next) continue;
      const issued = this.#save(entry, next.run);
      if (next.ticket) this.#launch(issued, next.ticket, false);
      this.wake();
      return;
    }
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
      try {
        if (receipt && !this.#closed) {
          const result =
            reply.kind === "done" && !permit.current() ? ({ kind: "uncertain", reason: "grant" } as const) : reply;
          this.#save(receipt, finish(receipt.view, ticket, result, this.clock.now()));
        }
      } catch (cause) {
        this.report(cause);
      }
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
    this.#outbox.close();
    this.#recheck?.();
    for (const live of this.#live.values()) live.withdraw();
    this.#live.clear();
  }
}
