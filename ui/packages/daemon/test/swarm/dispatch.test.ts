/** Drive the dispatcher through completion, cancellation and lost writes (DMN-1741, AGT-536, DMN-1768). */
import { expect, test } from "bun:test";
import { SwarmPlan, swarmStatus } from "@omfp/protocol";
import type { Permit } from "../../src/agent/tasks.ts";
import { ManualClock } from "../../src/features/jobs/clock.ts";
import { Store } from "../../src/kernel/store.ts";
import { RunBook } from "../../src/swarm/book.ts";
import { Dispatcher, type Fleet } from "../../src/swarm/dispatch.ts";
import type { Outcome, Ticket } from "../../src/swarm/schedule.ts";

const plan = SwarmPlan({
  version: 1,
  requestId: "one",
  workspaceId: "b".repeat(26),
  access: "full",
  slots: 1,
  depth: 2,
  retries: 1,
  pool: [{ name: "work", offer: "pi" }],
  tasks: [{ id: "coordinator", goal: "report" }],
});
const grants = () => [{ member: { name: "work", kind: "pi" } }] as const;
const work = { name: "work", node: "local", account: "office", slots: 1, nodeSlots: 2 };
function fixture(missedStops = 0) {
  const store = new Store(":memory:");
  const book = new RunBook(store);
  const clock = new ManualClock(1);
  const calls: { ticket: Ticket; permit: Permit; reply: (o: Outcome) => void }[] = [];
  const confirmed = Promise.withResolvers<boolean>();
  const errors: unknown[] = [];
  const interrupted: string[] = [];
  let current = [work];
  const fleet: Fleet = {
    available: () => current,
    otherUsage: () => [],
    run: async (receipt, ticket, permit) => {
      const held = book.get(ticket.runId);
      expect(held.view.revision).toBe(receipt.view.revision);
      const ack = Promise.withResolvers<Outcome>();
      calls.push({ ticket, permit, reply: ack.resolve });
      return ack.promise;
    },
    halt: async (receipt, at) => {
      interrupted.push(swarmStatus(book.get(receipt.view.runId).view));
      expect(calls[0]?.ticket.at.threadId).toBe(at.threadId);
      if (interrupted.length <= missedStops) return false;
      return confirmed.promise;
    },
  };
  const dispatch = new Dispatcher(book, fleet, clock, (e) => errors.push(e));
  return {
    book,
    clock,
    calls,
    confirmed,
    errors,
    interrupted,
    dispatch,
    offer(seats: typeof current) {
      current = seats;
    },
    [Symbol.dispose]() {
      dispatch.close();
      store.close();
    },
  };
}
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

// spec: DMN-1741
test("persist before send, rotate competing runs and hold a disconnected stop until acknowledgement", async () => {
  using f = fixture();
  const a = f.dispatch.start(plan, grants);
  const b = f.dispatch.start({ ...plan, requestId: "two" }, grants);
  await turn();
  expect(f.calls).toHaveLength(1);
  const first = f.calls[0];
  if (!first) throw new Error("The first run never reached its agent.");
  expect(first.permit.current()).toBe(true);
  f.dispatch.control({ runId: a.runId, action: "stop" });
  expect(first.permit.current()).toBe(false);
  expect(first.permit.signal.aborted).toBe(true);
  expect(f.interrupted).toEqual(["stopping"]);
  first.reply({ kind: "done", text: "stale" });
  await turn();
  expect(f.calls).toHaveLength(1);
  expect(swarmStatus(f.book.get(a.runId).view)).toBe("stopping");
  f.confirmed.resolve(true);
  await turn();
  expect(swarmStatus(f.book.get(a.runId).view)).toBe("stopped");
  const second = f.calls[1];
  if (!second) throw new Error("The next run did not inherit released capacity.");
  expect(second.ticket.runId).toBe(b.runId);
  second.reply({ kind: "done", text: "ok" });
  await turn();
  expect(swarmStatus(f.book.get(b.runId).view)).toBe("done");
  expect(f.errors).toEqual([]);
});

// spec: DMN-1741
test("revoked work cannot start and expiry withdraws an in-flight grant even without a reply", async () => {
  using f = fixture();
  const a = f.dispatch.start(plan, grants);
  await turn();
  const first = f.calls[0];
  if (!first) throw new Error("The dispatcher never reached its agent.");
  f.offer([]);
  const b = f.dispatch.start({ ...plan, requestId: "two" }, grants);
  await turn();
  expect(swarmStatus(f.book.get(b.runId).view)).toBe("blocked");
  expect(first.permit.current()).toBe(false);
  f.clock.set(first.ticket.until);
  expect(first.permit.signal.aborted).toBe(true);
  expect(swarmStatus(f.book.get(a.runId).view)).toBe("uncertain");
  first.reply({ kind: "done", text: "late" });
  await turn();
  expect(swarmStatus(f.book.get(a.runId).view)).toBe("uncertain");
  expect(f.calls).toHaveLength(1);
  expect(f.errors).toEqual([]);
});

// spec: DMN-1741
test("after a disconnect the existing stop retries the cancellation, never the task", async () => {
  using f = fixture(2);
  const a = f.dispatch.start(plan, grants);
  await turn();
  f.dispatch.control({ runId: a.runId, action: "stop" });
  await turn();
  expect(f.interrupted).toHaveLength(1);
  expect(swarmStatus(f.book.get(a.runId).view)).toBe("stopping");
  f.confirmed.resolve(true);
  for (const [prior, delay] of [
    [1, 2000],
    [2, 4000],
  ] as const) {
    f.clock.advance(delay - 1);
    await turn();
    expect(f.interrupted).toHaveLength(prior);
    f.clock.advance(1);
    await turn();
    expect(f.interrupted).toHaveLength(prior + 1);
  }
  expect(swarmStatus(f.book.get(a.runId).view)).toBe("stopped");
  expect(f.calls).toHaveLength(1);
  expect(f.errors).toEqual([]);
});

// spec: DMN-1741, AGT-532
test("revoking a running seat invalidates its tools and result even if another account is available", async () => {
  using f = fixture();
  const { runId } = f.dispatch.start(plan, grants);
  await turn();
  const active = f.calls[0];
  if (!active) throw new Error("Missing first coordinator turn.");
  const task = { tasks: [{ id: "check", goal: "Review" }] };
  for (const seat of [
    { ...work, slots: 0 },
    { ...work, nodeSlots: 0 },
    { ...work, name: "home" },
  ]) {
    f.offer([seat]);
    expect(active.permit.current()).toBe(false);
    expect(() => active.permit.delegate(task)).toThrow(/live swarm/);
  }
  active.reply({ kind: "done", text: "late" });
  await turn();
  expect(f.dispatch.read(runId).jobs.map((j) => j.step)).toEqual([
    { kind: "uncertain", reason: "grant", at: active.ticket.at },
  ]);
  expect(f.calls).toHaveLength(1);
  expect(f.errors).toEqual([]);
});

// spec: AGT-536
test("task_wait lists queued work once and excludes the batch already in the current turn", async () => {
  using f = fixture();
  f.dispatch.start(plan, grants);
  await turn();
  const lead = f.calls[0];
  if (!lead) throw new Error("Missing first coordinator turn.");
  const task = { tasks: [{ id: "check", goal: "Check" }] };
  expect(lead.permit.delegate(task)).toEqual(["check"]);
  expect(lead.permit.pending()).toEqual(["check"]);
  lead.reply({ kind: "done", text: "waiting" });
  await turn();
  const child = f.calls[1];
  if (!child) throw new Error("A waiting coordinator did not release its slot.");
  child.reply({ kind: "done", text: "ok" });
  await turn();
  const response = f.calls[2];
  if (!response) throw new Error("The result did not resume the coordinator.");
  expect(response.permit.pending()).toEqual([]);
  expect(lead.permit.current()).toBe(false);
  expect(() => lead.permit.delegate({ tasks: [{ id: "late", goal: "no" }] })).toThrow(/active|live/);
});

// spec: DMN-1768
test("losing a settlement records uncertainty against that exact revision without sending again", async () => {
  using f = fixture();
  const a = f.dispatch.start(plan, grants);
  await turn();
  const first = f.calls[0];
  if (!first) throw new Error("Missing first coordinator turn.");
  const save = f.book.save.bind(f.book);
  const primary = new Error("The completion could not be stored.");
  let writes = 0;
  f.book.save = (...args) => {
    if (++writes === 1) throw primary;
    return save(...args);
  };
  first.reply({ kind: "done", text: "may have changed the checkout" });
  await turn();
  expect(f.errors).toEqual([primary]);
  expect(swarmStatus(f.book.get(a.runId).view)).toBe("uncertain");
  expect(writes).toBe(2);
  expect(first.permit.current()).toBe(false);
  f.clock.set(first.ticket.until);
  f.dispatch.control({ action: "resume", runId: a.runId });
  await turn();
  expect(f.calls).toHaveLength(1);
});

// spec: DMN-1768
test("a broken fallback suspends that owner and keeps Stop available after storage recovers", async () => {
  using f = fixture();
  const a = f.dispatch.start(plan, grants);
  await turn();
  const first = f.calls[0];
  if (!first) throw new Error("Missing first coordinator turn.");
  const save = f.book.save.bind(f.book);
  const primary = new Error("The completion could not be stored.");
  const fallback = new Error("The uncertainty could not be stored.");
  let writes = 0;
  f.book.save = () => {
    throw ++writes === 1 ? primary : fallback;
  };
  first.reply({ kind: "done", text: "possible effects" });
  await turn();
  f.book.save = save;
  expect(writes).toBe(2);
  expect(f.errors).toHaveLength(1);
  const failure = f.errors[0];
  if (!(failure instanceof AggregateError)) throw new Error("Lost a settlement failure.");
  expect(failure.errors).toEqual([primary, fallback]);
  expect(first.permit.signal.aborted).toBe(true);
  expect(() => f.dispatch.control({ action: "resume", runId: a.runId })).toThrow(/suspended/);
  expect(() => f.dispatch.start(plan, grants)).toThrow(/suspended/);
  f.dispatch.control({ action: "stop", runId: a.runId });
  f.confirmed.resolve(true);
  await turn();
  expect(swarmStatus(f.book.get(a.runId).view)).toBe("stopped");
  expect(f.calls).toHaveLength(1);
});

// spec: DMN-1768
test("a lost acknowledgement cannot overwrite a committed result with the fallback", async () => {
  using f = fixture();
  const a = f.dispatch.start(plan, grants);
  await turn();
  const first = f.calls[0];
  if (!first) throw new Error("Missing first coordinator turn.");
  const save = f.book.save.bind(f.book);
  const primary = new Error("Lost the write acknowledgement.");
  f.book.save = (...args) => {
    save(...args);
    throw primary;
  };
  first.reply({ kind: "done", text: "saved" });
  await turn();
  expect(() => f.dispatch.read(a.runId)).toThrow(/suspended/);
  const failure = f.errors[0];
  if (!(failure instanceof AggregateError)) throw new Error("Lost a settlement failure.");
  expect(failure.errors[0]).toBe(primary);
  expect(failure.errors[1]).toMatchObject({ code: "conflict" });
  expect(f.book.get(a.runId).view.jobs[0]?.step).toMatchObject({ kind: "done", text: "saved" });
  expect(f.calls).toHaveLength(1);
});

// spec: DMN-1768
test("two failed writes withdraw the other live children of that run and leave a neighbour running", async () => {
  using f = fixture();
  f.offer([{ ...work, slots: 3, nodeSlots: 3 }]);
  const run = f.dispatch.start(
    SwarmPlan({
      ...plan,
      slots: 2,
      tasks: [
        ...plan.tasks,
        { id: "left", parent: "coordinator", goal: "first change" },
        { id: "right", parent: "coordinator", goal: "second change" },
      ],
    }),
    grants,
  );
  await turn();
  f.calls[0]?.reply({ kind: "done", text: "assigned" });
  const other = f.dispatch.start({ ...plan, requestId: "unrelated" }, grants);
  await turn();
  const left = f.calls.find((c) => c.ticket.id === "left");
  const right = f.calls.find((c) => c.ticket.id === "right");
  const neighbour = f.calls.find((c) => c.ticket.runId === other.runId);
  if (!left || !right || !neighbour) throw new Error("Expected two child agents and one unrelated coordinator.");
  const save = f.book.save.bind(f.book);
  f.book.save = () => {
    throw new Error("The disk is full.");
  };
  left.reply({ kind: "done", text: "left result" });
  await turn();
  f.book.save = save;
  expect(f.errors).toHaveLength(1);
  expect(right.permit.signal.aborted).toBe(true);
  expect(right.permit.current()).toBe(false);
  expect(neighbour.permit.current()).toBe(true);
  right.reply({ kind: "done", text: "late" });
  neighbour.reply({ kind: "done", text: "accepted" });
  await turn();
  expect(() => f.dispatch.read(run.runId)).toThrow(/suspended/);
  expect(swarmStatus(f.dispatch.read(other.runId))).toBe("done");
  expect(f.calls).toHaveLength(4);
});
