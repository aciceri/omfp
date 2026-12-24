/** DMN-1800, DMN-1801, DMN-1806. A slow decision can outlive a whole inbox of faster ones. */
import { expect, test } from "bun:test";
import { ManualClock } from "../../src/features/jobs/clock.ts";
import { Mailbox } from "../../src/handoff/mailbox.ts";
import type { Pairing } from "../../src/handoff/pairing.ts";
import { Store } from "../../src/kernel/store.ts";

const peer = Object.freeze({ node: "Home", project: "atlas", origin: "http://127.0.0.1:7420" });
const pair: Pairing = Object.freeze({
  local: "Work",
  workspace: "/atlas",
  peer,
  revision: "1".repeat(64),
  token: "2".repeat(64),
  outgoing: "3".repeat(64),
});

// spec: DMN-1800, DMN-1801
test("a draft expires at 24 hours even if the alarm runs late", () => {
  const store = new Store(":memory:");
  const elapsed = new ManualClock(0),
    alarms = new ManualClock(0);
  const box = new Mailbox(store, { now: () => elapsed.now(), at: (at, fire) => alarms.at(at, fire) });
  try {
    const waiting = draft(box),
      starting = draft(box);
    expect(() => box.record(pair, "another-project", waiting.id, waiting.prompt)).toThrow(/different contents/);
    box.finish(starting, "home");
    const day = 24 * 60 * 60 * 1000;
    elapsed.set(day - 1);
    expect(box.get(waiting.id)).toEqual(waiting);
    elapsed.set(day);
    expect(box.pending()).toHaveLength(0);
    expect(() => box.finish(waiting, "late")).toThrow(/no longer available/);
    expect(box.get(waiting.id)?.state).toBe("closed");
    box.reopen(starting, "home");
    expect(box.get(starting.id)).toMatchObject({ state: "received", threadId: "home" });
    alarms.set(day);
    expect(box.pending()).toHaveLength(0);
  } finally {
    box.close();
    store.close();
  }
});
const workspace = "atlas";
function draft(box: Mailbox, from = pair) {
  const id = crypto.randomUUID();
  box.record(from, workspace, id, "morning");
  const row = box.get(id);
  if (row?.state !== "draft") throw new Error("The new test draft did not reach the inbox.");
  return row;
}
function fill(box: Mailbox, count = 256) {
  return Array.from({ length: count }, () => {
    const id = crypto.randomUUID();
    box.record(pair, workspace, id, "other", { threadId: "busy", state: "sent" });
    return id;
  });
}

// spec: DMN-1800, DMN-1801, DMN-1806
test("accepting or dismissing an old draft creates a new receipt even when the last 256 transfers were newer", () => {
  const store = new Store(":memory:");
  const clock = new ManualClock(0);
  let box = new Mailbox(store, clock);
  try {
    const first = draft(box),
      second = draft(box),
      third = draft(box);
    clock.advance(23 * 60 * 60 * 1000);
    const history = fill(box);
    const snapshot = box.pending();
    expect(snapshot).toHaveLength(3);
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(snapshot.every(Object.isFrozen)).toBe(true);
    box.finish(first, "picked");
    box.finish(second, null);
    box.finish(third, "failed");
    box.reopen(third, "failed");
    box.close();
    box = new Mailbox(store, clock);
    const links = box.links(workspace, "picked");
    expect(links.map((link) => link.id)).toEqual([first.id]);
    expect(Object.isFrozen(links)).toBe(true);
    expect(links.every(Object.isFrozen)).toBe(true);
    expect(snapshot).toHaveLength(3);
    expect(box.get(second.id)?.state).toBe("closed");
    expect(box.links(workspace, "busy").map((link) => link.id)).toEqual(history.slice(-32).reverse());
    expect(history.filter((id) => box.get(id))).toEqual(history.slice(3));
    expect(box.pending().map((d) => d.id)).toEqual([third.id]);
    expect(() => box.finish(third, "stale")).toThrow(/no longer available/);
    clock.advance(60 * 60 * 1000);
    expect(box.pending()).toHaveLength(0);
    expect(box.get(first.id)).toMatchObject({ state: "received", threadId: "picked" });
    expect(() => box.record(pair, workspace, second.id, "changed")).toThrow(/different contents/);
  } finally {
    box.close();
    store.close();
  }
});

// spec: DMN-1800, DMN-1806
test("a late delivery reply still links its source and cannot confirm another transfer with a recycled id", () => {
  const store = new Store(":memory:");
  const box = new Mailbox(store, new ManualClock(0));
  try {
    const late = crypto.randomUUID(),
      recycled = crypto.randomUUID();
    const send = (id: string, state: "sending" | "sent") =>
      box.record(pair, workspace, id, "slow", { threadId: "source", state });
    send(late, "sending");
    send(recycled, "sending");
    const waiting = crypto.randomUUID();
    send(waiting, "sending");
    fill(box, 255);
    send(waiting, "sent");
    box.record(pair, workspace, recycled, "replacement", { threadId: "other", state: "sending" });
    send(late, "sent");
    expect(box.links(workspace, "source").map((link) => link.id)).toEqual([late, waiting]);
    const confirm = (threadId: string, text: string) =>
      box.record(pair, workspace, recycled, text, { threadId, state: "sent" });
    expect(() => confirm("source", "replacement")).toThrow(/received the draft/);
    expect(() => confirm("other", "slow")).toThrow(/received the draft/);
    expect(box.links(workspace, "other")).toHaveLength(0);
  } finally {
    box.close();
    store.close();
  }
});

// spec: DMN-1800, DMN-1801
test("the eighth draft per pairing and the 64th overall also bound a failed start's rollback", () => {
  const store = new Store(":memory:");
  const clock = new ManualClock(0);
  const box = new Mailbox(store, clock);
  try {
    const first = draft(box);
    box.finish(first, "pending");
    const spare = draft(box, Object.freeze({ ...pair, revision: "9".repeat(64) }));
    box.finish(spare, "late");
    const add = (n: number) =>
      box.record(
        Object.freeze({ ...pair, revision: n.toString(16).repeat(64) }),
        workspace,
        crypto.randomUUID(),
        "next",
      );
    for (let i = 0; i < 8; i++) add(1);
    expect(() => add(1)).toThrow(/inbox is full/);
    box.reopen(first, "pending");
    expect(box.pending().some((d) => d.id === first.id)).toBe(false);
    for (let n = 2; n <= 8; n++) for (let i = 0; i < 8; i++) add(n);
    expect(() => add(9)).toThrow(/inbox is full/);
    box.reopen(spare, "late");
    expect(box.pending().some((d) => d.id === spare.id)).toBe(false);
    expect(box.pending()).toHaveLength(64);
    clock.advance(24 * 60 * 60 * 1000);
    expect(box.pending()).toHaveLength(0);
    add(9);
    expect(box.pending()).toHaveLength(1);
  } finally {
    box.close();
    store.close();
  }
});
