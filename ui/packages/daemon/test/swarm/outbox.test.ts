import { expect, test } from "bun:test";
import { Commit, SwarmPlan, swarmStatus } from "@omfp/protocol";
import { ManualClock } from "../../src/features/jobs/clock.ts";
import { Store } from "../../src/kernel/store.ts";
import { RunBook } from "../../src/swarm/book.ts";
import { Dispatcher, type Fleet } from "../../src/swarm/dispatch.ts";
import type { Integration } from "../../src/swarm/publish.ts";

const base = Commit("a".repeat(40)),
  patch = Commit("b".repeat(40)),
  combined = Commit("c".repeat(40));
function fixture() {
  const store = new Store(":memory:");
  const book = new RunBook(store);
  const clock = new ManualClock(1);
  const checked = Promise.withResolvers<boolean>();
  const sent = Promise.withResolvers<void>();
  const reached = Promise.withResolvers<void>();
  const checking = Promise.withResolvers<void>();
  let head = base;
  let checks = 0,
    pushes = 0;
  const errors: unknown[] = [];
  function integration(id: string): Integration {
    return {
      async prepare() {
        return combined;
      },
      async check() {
        checks++;
        checking.resolve();
        return checked.promise;
      },
      async tip() {
        return head;
      },
      async push() {
        pushes++;
        expect(book.get(id).view.publication).toEqual({ kind: "sending", from: base, commit: combined });
        reached.resolve();
        await sent.promise;
      },
      problem: (_op, e) => errors.push(e),
    };
  }
  const fleet: Fleet = {
    available: () => [{ name: "p", node: "local", account: "office", slots: 2, nodeSlots: 2 }],
    otherUsage: () => [],
    async halt() {
      return true;
    },
    async run(_r, ticket) {
      if (ticket.id === "worker") return { kind: "done", commit: patch, text: "Ready" };
      if (ticket.id === "review") return { kind: "done", commit: patch, text: `APPROVE ${patch}` };
      return { kind: "done", text: "finished" };
    },
    integration: (entry) => integration(entry.view.runId),
  };
  const restart = () => new Dispatcher(book, fleet, clock, (e) => errors.push(e));
  let owner = restart();
  const start = (requestId: string) =>
    owner.start(
      SwarmPlan({
        version: 1,
        workspaceId: "b".repeat(26),
        access: "full",
        depth: 2,
        slots: 1,
        retries: 1,
        requestId,
        pool: [{ name: "p", offer: "pi" }],
        target: { name: "team", suite: "fast", branch: "main", base, offer: "e".repeat(64) },
        tasks: [
          { id: "coordinator", goal: "start" },
          { id: "worker", parent: "coordinator", role: "writer", goal: "fix" },
          { id: "review", parent: "worker", role: "reviewer", goal: "check" },
        ],
      }),
      () => [{ member: { kind: "pi", name: "p" } }],
      () => ({ revision: "d".repeat(64), lock: "e".repeat(64) }),
    ).runId;
  return {
    start,
    checking,
    checked,
    sent,
    reached,
    book,
    errors,
    get checks() {
      return checks;
    },
    get pushes() {
      return pushes;
    },
    get owner() {
      return owner;
    },
    accept() {
      head = combined;
    },
    status: (id: string) => swarmStatus(book.get(id).view),
    restart() {
      owner.close();
      owner = restart();
    },
    [Symbol.dispose]() {
      owner.close();
      store.close();
    },
  };
}
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
// spec: DMN-1748
test("one integrator owns a target at a time and stop while checking cannot send", async () => {
  using f = fixture();
  const a = f.start("first"),
    b = f.start("second");
  await f.checking.promise;
  await turn();
  expect(f.checks).toBe(1);
  expect(f.owner.control({ action: "stop", runId: a }).mode).toBe("stopped");
  f.checked.resolve(true);
  await f.reached.promise;
  expect(f.status(a)).toBe("stopped");
  expect(f.checks).toBe(2);
  expect(f.pushes).toBe(1);
  f.accept();
  f.sent.resolve();
  await turn();
  expect(f.status(b)).toBe("done");
  expect(f.errors).toEqual([]);
});
// spec: DMN-1748, PRT-645
test("reopening an in-flight push and inspecting it again only reads the target", async () => {
  using f = fixture();
  const id = f.start("reply-lost");
  f.checked.resolve(true);
  await f.reached.promise;
  f.restart();
  await turn();
  expect(f.status(id)).toBe("uncertain");
  f.accept();
  f.sent.resolve();
  await turn();
  expect(f.status(id)).toBe("uncertain");
  f.owner.control({ action: "inspect", runId: id });
  await turn();
  expect(f.status(id)).toBe("done");
  expect(() => f.owner.control({ action: "inspect", runId: id })).toThrow(/unconfirmed/);
  expect(f.pushes).toBe(1);
  expect(f.checks).toBe(1);
  expect(f.errors).toEqual([]);
});
// spec: DMN-1748
test("a stopped publication can record evidence without starting another dispatch", async () => {
  using f = fixture();
  const id = f.start("late");
  f.checked.resolve(true);
  await f.reached.promise;
  f.owner.control({ action: "stop", runId: id });
  f.restart();
  await turn();
  f.accept();
  f.sent.resolve();
  await turn();
  f.owner.control({ action: "inspect", runId: id });
  await turn();
  expect(f.status(id)).toBe("stopped");
  expect(f.book.get(id).view.publication?.kind).toBe("confirmed");
  expect(f.pushes).toBe(1);
  expect(f.errors).toEqual([]);
});

// spec: DMN-1748
test("a check interrupted by owner replacement cannot release a later push", async () => {
  using f = fixture();
  const id = f.start("recheck");
  await f.checking.promise;
  f.restart();
  f.checked.resolve(true);
  await turn();
  expect(f.book.get(id).view.publication).toEqual({ kind: "failed", reason: "interrupted" });
  expect(f.status(id)).toBe("incomplete");
  expect(f.checks).toBe(1);
  expect(f.pushes).toBe(0);
});
