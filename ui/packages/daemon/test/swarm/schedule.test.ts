/** Explore task order, capacity, recovery and budgets (AGT-530 to AGT-534, AGT-537, AGT-540, AGT-542, PRT-647). */
import { expect, test } from "bun:test";
import { SwarmControl, SwarmDelegation, SwarmPlan, SwarmView, swarmStatus as status, swarmSpend } from "@omfp/protocol";
import { acknowledgeStop, control, delegate, recover } from "../../src/swarm/control.ts";
import {
  begin,
  type Capacity,
  decide,
  finish,
  inbox,
  occupancy,
  pressure,
  type Ticket,
} from "../../src/swarm/schedule.ts";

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
function start(slots: number, budget?: SwarmPlan["budget"]) {
  const plan = SwarmPlan({
    version: 1,
    workspaceId: "a".repeat(26),
    requestId: "r1",
    access: "full",
    slots,
    depth: 2,
    retries: 1,
    ...(budget && { budget }),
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

// spec: AGT-533
test("stop one branch before interrupt, accept only its acknowledgement and keep the sibling moving", () => {
  const parent = active(start(2));
  const left = active(done(parent.run, parent.ticket));
  const right = active(left.run);
  const pause = control(right.run, { runId: "run", action: "pause" });
  expect(pick(pause)).toBeUndefined();
  expect(() => SwarmControl({ runId: "run", action: "stop_branch" })).toThrow();
  expect(() => SwarmControl({ runId: "run", action: "stop", taskId: "panel" })).toThrow();
  expect(() => control(pause, { runId: "run", action: "stop_branch", taskId: "lead" })).toThrow(/branch/);
  const branch = control(pause, { runId: "run", action: "stop_branch", taskId: "queue" });
  expect(branch.jobs.map((j) => j.step.kind)).toEqual(["waiting", "stopping", "working", "stopped", "queued"]);
  expect(done(branch, left.ticket)).toBe(branch);
  expect(acknowledgeStop(branch, left.ticket.at.threadId, 7)).toBe(branch);
  const confirmed = acknowledgeStop(branch, left.ticket.at.threadId, left.ticket.attempt);
  const paused = done(confirmed, right.ticket);
  expect(pick(paused)).toBeUndefined();
  const review = active(control(paused, { runId: "run", action: "resume" }));
  expect(review.ticket.id).toBe("review-b");
  const stop = control(review.run, { runId: "run", action: "stop" });
  expect(status(stop)).toBe("stopping");
  expect(stop.epoch).toBe(2);
  const restored = recover(SwarmView(JSON.parse(JSON.stringify(stop))), () => false);
  expect(done(restored, review.ticket)).toBe(restored);
  expect(pick(restored)).toBeUndefined();
  const stopped = acknowledgeStop(restored, review.ticket.at.threadId, review.ticket.attempt);
  expect(status(stopped)).toBe("stopped");
  expect(control(stopped, { runId: "run", action: "stop" })).toBe(stopped);
  expect(() => control(stopped, { runId: "run", action: "resume" })).toThrow(/stopped/);
});

// spec: AGT-534
test("a live caller can add children once, but it cannot enlarge the grant or outlive its attempt", () => {
  const lead = active(start(1));
  const offer = SwarmDelegation({ tasks: [{ id: "extra", on: "home", goal: "Check" }] });
  const more = delegate(lead.run, lead.ticket, offer, 2);
  expect(more.jobs.at(-1)?.task.parent).toBe("lead");
  expect(delegate(more, lead.ticket, offer, 3)).toBe(more);
  expect(() => delegate(more, lead.ticket, SwarmDelegation({ tasks: [{ id: "extra", goal: "changed" }] }), 2)).toThrow(
    /different/,
  );
  expect(() => SwarmDelegation({ tasks: [{ id: "bad", goal: "Fix", parent: "other" }] })).toThrow();
  expect(() =>
    delegate(lead.run, lead.ticket, SwarmDelegation({ tasks: [{ id: "x", on: "unknown", goal: "Check" }] }), 2),
  ).toThrow(/pool/);
  expect(() => delegate(more, lead.ticket, offer, 100)).toThrow(/active/);
  const lost = recover(more, () => false);
  expect(status(lost)).toBe("uncertain");
  expect(recover(lost, () => false)).toBe(lost);
  expect(() => delegate(lost, lead.ticket, offer, 2)).toThrow(/active/);
  expect(recover(more, () => true)).toBe(more);
  expect(done(lost, lead.ticket)).toBe(lost);
});

// spec: AGT-530, AGT-531, AGT-532, AGT-533
test("all completion orders and stop points of the two-slot tree preserve capacity and retire every ticket", () => {
  const frontier: { run: SwarmView; active: readonly Ticket[] }[] = [{ run: start(2), active: [] }];
  const seen = new Set<string>();
  let ends = 0;
  while (frontier.length) {
    const point = frontier.pop();
    if (!point) break;
    const { run, active } = point;
    const key = JSON.stringify(run);
    if (seen.has(key)) continue;
    seen.add(key);
    expect(active.length).toBeLessThanOrEqual(2);
    expect(new Set(active.map((t) => t.at.member)).size).toBe(active.length);
    expect(occupancy(run, seats)).toHaveLength(active.length);
    let cut = control(run, { runId: "run", action: "stop" });
    for (const ticket of active) {
      expect(done(cut, ticket)).toBe(cut);
      expect(pick(cut)).toBeUndefined();
      cut = acknowledgeStop(cut, ticket.at.threadId, ticket.attempt);
    }
    expect(status(cut)).toBe("stopped");
    const launch = pick(run);
    if (launch?.ticket) frontier.push({ run: launch.run, active: [...active, launch.ticket] });
    for (const ticket of active) frontier.push({ run: done(run, ticket), active: active.filter((t) => t !== ticket) });
    if (!active.length && !launch) {
      ends++;
      expect(run.jobs.map((j) => j.seen)).toEqual([2, 1, 1, 0, 0]);
      expect(run.jobs.map((j) => j.attempt)).toEqual([2, 2, 2, 1, 1]);
      expect(status(run)).toBe("done");
    }
  }
  expect(ends).toBeGreaterThan(1);
  expect(seen.size).toBeGreaterThan(20);
});

// spec: AGT-537
test("an instruction arriving mid-turn stays queued once, without replay on a stale observation", () => {
  const base = start(1);
  const first = active(SwarmView({ ...base, jobs: base.jobs.slice(0, 1) }));
  const note = {
    runId: "run",
    taskId: "lead",
    revision: first.run.revision,
    action: "steer",
    text: "test it too",
  } as const;
  const changed = control(first.run, note);
  expect(() => control(changed, note)).toThrow(/changed/);
  expect(() => control(changed, { ...note, revision: changed.revision })).toThrow(/queued/);
  const follow = active(done(changed, first.ticket));
  expect(follow.ticket.at).toEqual(first.ticket.at);
  expect(follow.run.jobs[0]?.note).toBe(note.text);
  const finished = done(follow.run, follow.ticket);
  expect(status(finished)).toBe("done");
  expect(finished.jobs[0]?.note).toBeUndefined();
  expect(pick(finished)).toBeUndefined();
});

// spec: AGT-540
test("returning parents keep their conversation even after a busy refusal with an idle alternative", () => {
  const base = start(1);
  const two = SwarmView({
    ...base,
    jobs: base.jobs.slice(0, 2).map((job, i) => (i ? job : { ...job, task: { id: "lead", goal: "delegate" } })),
  });
  const first = active(two);
  const child = active(done(first.run, first.ticket));
  const result = active(done(child.run, child.ticket));
  expect(result.ticket.at).toEqual(first.ticket.at);
  const refused = finish(result.run, result.ticket, { kind: "refused", reason: "busy" }, 2);
  const blocked = [{ ...work, retryAt: 10 }, home];
  expect(decide(refused, blocked, [], { threadId: "new", now: 9, until: 20 })).toBeUndefined();
  const next = decide(refused, blocked, [], { threadId: "new", now: 10, until: 20 });
  expect(next?.ticket?.at).toEqual(first.ticket.at);
});

// spec: PRT-647, AGT-542
test("parallel siblings reserve from one allowance, returning parents need it too and only the owner can raise it", () => {
  const first = active(start(2, { unit: "turns", limit: 2 }));
  expect(swarmSpend(first.run)).toBe(1);
  const next = active(done(first.run, first.ticket));
  expect(swarmSpend(next.run)).toBe(2);
  expect(pick(next.run)).toBeUndefined();
  const complete = done(next.run, next.ticket);
  const blocked = pick(complete)?.run;
  if (!blocked) throw new Error("Missing refusal when out of turns");
  expect(blocked.jobs[2]?.step).toEqual({ kind: "blocked", reason: "budget" });
  expect(control(blocked, { runId: "run", action: "resume" })).toBe(blocked);
  expect(() => SwarmView({ ...blocked, budget: { unit: "turns", limit: 1 } })).toThrow();
  const extension = SwarmControl({ action: "extend", runId: "run", revision: blocked.revision, limit: 8 });
  const extended = control(blocked, extension);
  expect(extended.revision).toBe(blocked.revision + 1);
  expect(() => control(extended, extension)).toThrow(/changed/);
  expect(() => control(blocked, { action: "extend", runId: "run", revision: blocked.revision, limit: 2 })).toThrow(
    /higher/,
  );
  let run = SwarmView(JSON.parse(JSON.stringify(extended)));
  for (let i = 0; i < 6; i++) {
    const turn = active(run);
    run = done(turn.run, turn.ticket);
  }
  expect(status(run)).toBe("done");
  expect(swarmSpend(run)).toBe(8);
  expect(run.jobs.at(0)?.attempt).toBe(2);
});

// spec: DMN-1753, AGT-533
test("the receiving machine may stop a remote assignment but cannot issue instructions for it", () => {
  const run = start(1);
  const received = SwarmView({
    ...run,
    received: "desk",
    depth: 0,
    pool: run.pool.slice(1),
    jobs: [
      {
        task: { id: "fix", on: "home", goal: "Fix the queue" },
        attempt: 0,
        refusals: 0,
        seen: 0,
        step: { kind: "queued" },
      },
    ],
  });
  const { runId, revision } = received;
  expect(() =>
    control(received, { runId, action: "steer", taskId: "fix", revision, text: "Other instructions" }),
  ).toThrow(/originating run/);
  expect(status(control(received, { runId, action: "stop" }))).toBe("stopped");
});

// spec: AGT-542
test("confirmed refusals release the estimate, cheaper eligible work fits and a lost outcome still counts", () => {
  const initial = start(2, {
    unit: "estimatedUsdCents",
    limit: 15,
    prices: [
      { member: "work", perTurn: 10 },
      { member: "home", perTurn: 4 },
    ],
  });
  const first = active(initial);
  const retry = finish(first.run, first.ticket, { kind: "refused", reason: "busy" }, 2);
  expect(swarmSpend(retry)).toBe(0);
  const accepted = active(retry);
  const next = active(done(accepted.run, accepted.ticket));
  expect(next.ticket.at.member).toBe("home");
  expect(swarmSpend(next.run)).toBe(14);
  const recovered = recover(next.run, () => false);
  expect(swarmSpend(recovered)).toBe(14);
  expect(swarmSpend(control(recovered, { action: "stop", runId: "run" }))).toBe(14);
  expect(pick(recovered)?.run.jobs[2]?.step.kind).toBe("blocked");
});

// spec: AGT-531, AGT-532
test("capacity is fractional and both the slot and the lease must exist at dispatch", () => {
  const seat = { ...work, slots: 3, nodeSlots: 4 };
  expect(pressure(seat, [seat])).toBe(1 / 3);
  expect(pressure(seat, [seat, { ...seat, account: "another" }])).toBe(1 / 2);
  const initial = start(1);
  for (const unavailable of [
    { ...work, slots: 0 },
    { ...work, nodeSlots: 0 },
  ]) {
    const next = pick(initial, [unavailable, home]);
    expect(next?.ticket).toBeUndefined();
    expect(next?.run.jobs[0]?.step).toEqual({ kind: "blocked", reason: "grant" });
  }
  expect(decide(initial, seats, [], { threadId: "late", now: 10, until: 10 })).toBeUndefined();
  const first = active(initial);
  const result = finish(first.run, first.ticket, { kind: "done", text: "late" }, first.ticket.until);
  expect(result.jobs[0]?.step).toMatchObject({ kind: "uncertain", reason: "expired" });
  expect(pick(result)).toBeUndefined();
});

// spec: AGT-540
test("only the chosen account's unexpired busy period may redirect an unaccepted task", () => {
  const root = active(start(1));
  const child = active(done(root.run, root.ticket));
  expect(child.ticket.at.member).toBe("work");
  const waiting = finish(child.run, child.ticket, { kind: "refused", reason: "busy" }, 2);
  const backoff = [home, { ...work, retryAt: 8 }];
  const retry = (now: number) => decide(waiting, backoff, [], { threadId: "again", now, until: 20 });
  expect(retry(7)?.ticket).toMatchObject({
    id: child.ticket.id,
    attempt: 2,
    at: { threadId: "again", member: "home" },
  });
  expect(retry(8)?.ticket?.at).toEqual(child.ticket.at);
  expect(pick(waiting, [home, work])?.ticket?.at).toEqual(child.ticket.at);
});

// spec: AGT-537, AGT-530
test("a question consumes only the delivered batch and leaves concurrent guidance on the same thread", () => {
  const initial = start(1);
  const first = active(SwarmView({ ...initial, jobs: initial.jobs.slice(0, 2) }));
  const child = active(done(first.run, first.ticket));
  const report = finish(child.run, child.ticket, { kind: "failed", reason: "unavailable" }, 2);
  const parent = active(report);
  expect(inbox(parent.run, "lead")).toEqual([{ id: "queue", result: "failed", reason: "unavailable" }]);
  const steer = {
    action: "steer",
    taskId: "lead",
    runId: "run",
    revision: parent.run.revision,
    text: "Continue with the log.",
  } as const;
  const question = { kind: "blocked", reason: "question" } as const;
  const paused = finish(parent.run, parent.ticket, question, 3);
  expect(paused.jobs[0]).toMatchObject({ step: question, seen: 1 });
  const issued = control(parent.run, steer);
  const queued = finish(issued, parent.ticket, question, 3);
  expect(queued.jobs[0]).toMatchObject({ step: { kind: "queued", at: first.ticket.at }, seen: 1, note: steer.text });
  expect(inbox(queued, "lead")).toEqual([]);
  const skip = finish(issued, parent.ticket, { kind: "blocked", reason: "grant" }, 3);
  expect(skip.jobs[0]?.step).toMatchObject({ kind: "blocked", reason: "grant" });
});

// spec: AGT-533, AGT-537, AGT-542
test("more money, a restored grant and guidance each address a different blocker", () => {
  const parent = active(start(2, { unit: "turns", limit: 3 }));
  const left = active(done(parent.run, parent.ticket));
  const right = active(left.run);
  const question = finish(right.run, left.ticket, { kind: "blocked", reason: "question" }, 2);
  const held = finish(question, right.ticket, { kind: "refused", reason: "grant" }, 3);
  const more = control(held, { action: "extend", runId: "run", revision: held.revision, limit: 4 });
  expect(more.jobs).toEqual(held.jobs);
  const resumed = control(more, { action: "resume", runId: "run" });
  expect(resumed.jobs[1]?.step).toEqual({ kind: "blocked", reason: "question", at: left.ticket.at });
  expect(resumed.jobs[2]?.step).toEqual({ kind: "queued", at: right.ticket.at });
  const guide = (run: SwarmView, taskId: string) =>
    control(run, { runId: "run", action: "steer", revision: run.revision, taskId, text: "Use a mock." });
  expect(guide(held, right.ticket.id).jobs[2]?.step).toEqual(held.jobs[2]?.step);
  expect(guide(held, left.ticket.id).jobs[1]).toMatchObject({
    note: "Use a mock.",
    step: { kind: "queued", at: left.ticket.at },
  });
  const stop = { action: "stop_branch", runId: "run", taskId: left.ticket.id } as const;
  const stopping = control(left.run, stop);
  expect(control(stopping, stop)).toBe(stopping);
  const lost = recover(left.run, () => false);
  for (const run of [lost, stopping, acknowledgeStop(stopping, left.ticket.at.threadId, left.ticket.attempt)]) {
    expect(() => guide(run, left.ticket.id)).toThrow(/Only an open task/);
  }
  expect(() => guide(left.run, "missing")).toThrow(/Only an open task/);
});

// spec: AGT-543
test("a full batch of sixteen maximum reports fits, and the next delivery starts at the seventeenth", () => {
  const base = start(1);
  const first = active(
    SwarmView({
      ...base,
      jobs: [
        base.jobs[0],
        ...Array.from({ length: 17 }, (_, index) => ({
          task: { id: `part-${index}`, goal: "Check", parent: "lead" },
          attempt: 0,
          refusals: 0,
          seen: 0,
          step: { kind: "queued" },
        })),
      ],
    }),
  );
  let run = done(first.run, first.ticket);
  for (let i = 0; i < 17; i++) {
    const child = active(run);
    run = finish(child.run, child.ticket, { kind: "done", text: "x".repeat(8192) }, 2);
  }
  const batch = active(run);
  expect(inbox(batch.run, "lead")).toHaveLength(16);
  expect(inbox(batch.run, "unknown")).toEqual([]);
  const next = active(done(batch.run, batch.ticket));
  expect(inbox(next.run, "lead").map((item) => item.id)).toEqual(["part-16"]);
  expect(status(done(next.run, next.ticket))).toBe("done");
});
