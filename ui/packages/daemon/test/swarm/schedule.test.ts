import { expect, test } from "bun:test";
import { SwarmPlan, SwarmView, swarmStatus as status } from "@omfp/protocol";
import { begin, type Capacity, decide, finish, inbox, occupancy, type Ticket } from "../../src/swarm/schedule.ts";

const work = { name: "work", node: "desk", account: "company", slots: 1, nodeSlots: 2 };
const home = { name: "home", node: "book", account: "private", slots: 1, nodeSlots: 1 };
const seats = [work, home];
const tasks = [
  { id: "lead", goal: "Collect the changes", on: "work" },
  { id: "queue", parent: "lead", goal: "Fix queue" },
  { id: "panel", parent: "lead", goal: "Fix panel" },
  { id: "review-a", parent: "queue", goal: "Review queue" },
  { id: "review-b", parent: "panel", goal: "Review panel" },
];
function start(slots: number) {
  const plan = SwarmPlan({
    version: 1,
    workspaceId: "a".repeat(26),
    requestId: "r1",
    access: "full",
    slots,
    depth: 2,
    retries: 1,
    pool: [
      { name: "work", offer: "pi" },
      { name: "home", offer: "b".repeat(64) },
    ],
    tasks,
  });
  return begin("run", plan, [
    { name: "work", kind: "pi" },
    {
      name: "home",
      kind: "native",
      identity: {
        id: "laptop",
        node: home.node,
        account: home.account,
        kind: "claude",
        access: "full",
        tools: "native",
        checksLogin: true,
      },
    },
  ]);
}
function pick(run: SwarmView, resources: readonly Capacity[] = seats, load = occupancy(run, seats)) {
  return decide(run, resources, load, { threadId: `t${run.revision}`, now: 1, until: 100 });
}
function active(run: SwarmView) {
  const next = pick(run);
  if (!next?.ticket) throw new Error("An eligible task had capacity but did not get a ticket.");
  return next;
}
function done(run: SwarmView, ticket: Ticket) {
  return finish(run, ticket, { kind: "done", text: ticket.id }, 2);
}

// spec: AGT-530
test("one or two slots finish the same five threads with a single return to each waiting parent", () => {
  for (const slots of [1, 2]) {
    let run = start(slots);
    const turns: string[] = [];
    const deliveries: string[] = [];
    const started: Ticket[] = [];
    const ids = new Map<string, string>();
    let high = 0;
    for (let i = 0; i < 30 && status(run) !== "done"; i++) {
      const next = pick(run);
      if (next?.ticket) {
        const { ticket } = next;
        turns.push(ticket.id);
        for (const result of inbox(run, ticket.id)) deliveries.push(result.id);
        const first = ids.get(ticket.id);
        if (first) expect(ticket.at.threadId).toBe(first);
        ids.set(ticket.id, ticket.at.threadId);
        started.push(ticket);
        high = Math.max(high, started.length);
        run = next.run;
      } else {
        const last = started.pop();
        if (!last) throw new Error("The queue stalled with no worker holding a slot.");
        run = done(run, last);
        expect(done(run, last)).toBe(run);
      }
      expect(SwarmView(JSON.parse(JSON.stringify(run)))).toEqual(run);
    }
    expect(high).toBe(slots);
    expect(turns.sort()).toEqual(["lead", "lead", "panel", "panel", "queue", "queue", "review-a", "review-b"]);
    expect(deliveries.sort()).toEqual(["panel", "queue", "review-a", "review-b"]);
    expect(ids.size).toBe(5);
    expect(status(run)).toBe("done");
  }
});

// spec: AGT-531
test("work already running on either a machine or an account counts across runs and follow-ups keep their place", () => {
  const initial = start(2);
  expect(pick(initial, seats, [work])).toBeUndefined();
  const first = active(initial);
  const ready = done(first.run, first.ticket);
  for (const other of [work, { ...work, node: "second" }])
    expect(pick(ready, seats, [other])?.ticket?.at.member).toBe("home");
  expect(
    pick(ready, [{ ...work, nodeSlots: 1 }, home], [{ ...home, node: "desk", account: "guest" }])?.ticket?.at.member,
  ).toBe("home");
  const writer = active(ready);
  const second = active(writer.run);
  expect(second.ticket.at.member).not.toBe(writer.ticket.at.member);
  expect(pick(second.run)).toBeUndefined();
  expect(pick(initial, [home])?.run.jobs[0]?.step.kind).toBe("blocked");
  expect(pick(initial, [home])?.ticket).toBeUndefined();
});

// spec: AGT-532
test("a lost receipt keeps its slot and an expired or stale attempt cannot publish a success", () => {
  const first = active(start(1));
  expect(done(first.run, { ...first.ticket, attempt: 99 })).toBe(first.run);
  expect(done(first.run, { ...first.ticket, epoch: 99 })).toBe(first.run);
  const late = finish(first.run, first.ticket, { kind: "done", text: "late" }, 101);
  expect(status(late)).toBe("uncertain");
  expect(occupancy(late, seats)).toHaveLength(1);
  expect(pick(late)).toBeUndefined();
  expect(done(late, first.ticket)).toBe(late);
  const refused = finish(first.run, first.ticket, { kind: "refused", reason: "busy" }, 2);
  const retry = active(refused);
  expect(retry.ticket.attempt).toBe(2);
  expect(done(retry.run, first.ticket)).toBe(retry.run);
  const blocked = finish(retry.run, retry.ticket, { kind: "refused", reason: "busy" }, 3);
  expect(status(blocked)).toBe("blocked");
  expect(pick(blocked)).toBeUndefined();
});

// spec: AGT-530, AGT-532
test("only success opens a prerequisite, and a refused handoff leaves the batch unread", () => {
  const base = start(2);
  const dependent = SwarmView({
    ...base,
    jobs: base.jobs.map((j) => (j.task.id === "panel" ? { ...j, task: { ...j.task, after: ["queue"] } } : j)),
  });
  const lead = active(dependent);
  const queue = active(done(lead.run, lead.ticket));
  expect(pick(queue.run)).toBeUndefined();
  const failed = finish(queue.run, queue.ticket, { kind: "failed", reason: "failed" }, 3);
  const skipped = pick(failed);
  if (!skipped || skipped.ticket) throw new Error("The dependent must be skipped without a dispatch.");
  expect(skipped.run.jobs.slice(1).map((j) => j.step.kind)).toEqual(["failed", "failed", "failed", "failed"]);
  const report = active(skipped.run);
  const batch = inbox(report.run, "lead");
  expect(batch.map((r) => r.id)).toEqual(["queue", "panel"]);
  const retry = active(finish(report.run, report.ticket, { kind: "refused", reason: "busy" }, 3));
  expect(inbox(retry.run, "lead")).toEqual(batch);
  const end = done(retry.run, retry.ticket);
  expect(inbox(end, "lead")).toEqual([]);
  expect(status(end)).toBe("incomplete");
});
