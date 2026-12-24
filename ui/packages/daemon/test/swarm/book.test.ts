/** Durable dispatch, duplicate requests and recovery from the saved revision (DMN-1740). */
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SwarmPlan, SwarmView, swarmStatus } from "@omfp/protocol";
import { Store } from "../../src/kernel/store.ts";
import { RunBook } from "../../src/swarm/book.ts";
import { acknowledgeStop, control, recover } from "../../src/swarm/control.ts";
import { decide, finish } from "../../src/swarm/schedule.ts";

const plan = SwarmPlan({
  version: 1,
  workspaceId: "f".repeat(26),
  requestId: "ask-once",
  access: "full",
  depth: 2,
  slots: 1,
  retries: 1,
  pool: [{ name: "local", offer: "pi" }],
  tasks: [
    { id: "lead", goal: "report" },
    { id: "write", parent: "lead", goal: "change" },
  ],
});
function enroll() {
  return [{ member: { kind: "pi", name: "local" } }] as const;
}
function file() {
  const dir = mkdtempSync(join(tmpdir(), "run-receipts-"));
  return {
    path: join(dir, "receipts.sqlite"),
    [Symbol.dispose]() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
function open(path: string) {
  const store = new Store(path);
  return {
    store,
    book: new RunBook(store),
    [Symbol.dispose]() {
      store.close();
    },
  };
}
function restart(path: string, runId: string) {
  using connection = open(path);
  const receipt = connection.book.get(runId);
  return connection.book.save(
    receipt,
    recover(receipt.view, () => false),
  );
}

// spec: DMN-1740
test("only one start can claim a request and only one dispatcher can claim a revision", () => {
  using f = file();
  using a = open(f.path);
  using b = open(f.path);
  const first = a.book.start(plan, enroll);
  const { runId } = first.view;
  expect(
    b.book.start(plan, () => {
      throw new Error("a retry reached enrollment");
    }),
  ).toEqual(first);
  expect(() => a.book.start({ ...plan, access: "supervised" }, enroll)).toThrow(/different/);
  expect(a.book.active()).toEqual([first]);
  const dispatch = decide(
    first.view,
    [{ name: "local", account: "default", node: "host", slots: 1, nodeSlots: 1 }],
    [],
    { threadId: "first", now: 1, until: 10 },
  );
  if (!dispatch?.ticket) throw new Error("The new run did not get its first dispatch.");
  for (const changed of [{ runId: "other" }, { workspaceId: "b".repeat(26) }, { revision: 2 }]) {
    expect(() => a.book.save(first, { ...dispatch.run, ...changed })).toThrow(/same swarm and the next revision/);
  }
  const renamed = SwarmView({
    ...dispatch.run,
    jobs: dispatch.run.jobs.map((j) => ({
      ...j,
      task: j.task.parent ? { ...j.task, parent: "new" } : { ...j.task, id: "new" },
    })),
  });
  expect(() => a.book.save(first, renamed)).toThrow(/saved assignment/);
  expect(a.book.get(runId)).toEqual(first);
  a.book.save(first, dispatch.run);
  expect(() => b.book.save(first, dispatch.run)).toThrow(/changed/);
  const lost = restart(f.path, runId);
  expect(swarmStatus(lost.view)).toBe("uncertain");
  expect(finish(lost.view, dispatch.ticket, { kind: "done", text: "late" }, 3)).toBe(lost.view);
  const stop = b.book.save(lost, control(lost.view, { action: "stop", runId }));
  expect(restart(f.path, runId)).toEqual(stop);
  const final = a.book.save(stop, acknowledgeStop(stop.view, "first", 1));
  expect(swarmStatus(final.view)).toBe("stopped");
  expect(b.book.active()).toEqual([]);
  expect(restart(f.path, runId)).toEqual(final);
  expect(a.book.start(plan, enroll)).toEqual(final);
  expect(b.book.list(plan.workspaceId)).toEqual([{ runId, status: "stopped", coordinator: "lead" }]);
  expect(b.book.list("a".repeat(26))).toEqual([]);
});

// spec: DMN-1740, DMN-1789
test("the stored revision, coordinator, status and active marker must match the run", () => {
  using a = open(":memory:");
  const first = a.book.start(plan, enroll);
  for (const column of ["revision=2", "coordinator='other'", "status='stopped'", "active=0"]) {
    a.store.db.exec(`SAVEPOINT inconsistent; UPDATE swarms SET ${column}`);
    expect(() => a.book.get(first.view.runId)).toThrow(/unreadable/);
    a.store.db.exec("ROLLBACK TO inconsistent; RELEASE inconsistent");
  }
  expect(a.book.get(first.view.runId)).toEqual(first);
});

// spec: DMN-1740, DMN-1741
test("a full run book still admits a retry, but a new request must wait for a stop", () => {
  using a = open(":memory:");
  const first = a.book.start(plan, enroll);
  const next = { ...plan, requestId: "waiting" };
  for (let i = 1; i < 32; i++) a.book.start({ ...plan, requestId: `run-${i}` }, enroll);
  expect(a.book.active()).toHaveLength(32);
  expect(() => a.book.start(next, enroll)).toThrow(/32 open/);
  expect(a.book.start(plan, enroll)).toEqual(first);
  a.book.save(first, control(first.view, { action: "stop", runId: first.view.runId }));
  expect(a.book.start(next, enroll).view.runId).not.toBe(first.view.runId);
  expect(a.book.active()).toHaveLength(32);
});

// spec: DMN-1740
test("an unreadable or transplanted receipt cannot dispatch and never includes raw prompts in the error", () => {
  using f = file();
  using a = open(f.path);
  const first = a.book.start(plan, enroll);
  const damaged = JSON.stringify({ ...first, view: { ...first.view, workspaceId: "e".repeat(26) } });
  const stoppedWithPending = JSON.stringify({ ...first, view: { ...first.view, mode: "stopped" } });
  for (const value of [damaged, stoppedWithPending, "private text", JSON.stringify({ ...first, bindings: [] })]) {
    a.store.db.query("UPDATE swarms SET snapshot=?").run(value);
    expect(() => a.book.get(first.view.runId)).toThrow(/unreadable/);
    expect(() => a.book.active()).toThrow(/unreadable/);
    expect(() => a.book.get(first.view.runId)).not.toThrow(/private text|change|report/);
  }
});
