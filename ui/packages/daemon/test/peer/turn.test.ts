/** DMN-1756. Drive both halves of a lost response at a controlled clock. */
import { expect, test } from "bun:test";
import { Commit } from "@omfp/protocol";
import { ManualClock } from "../../src/features/jobs/clock.ts";
import type { exchange } from "../../src/peer/channel.ts";
import { Seat } from "../../src/peer/enrollment.ts";
import type { Command, Reply } from "../../src/peer/protocol.ts";
import { type RemoteTurn, remoteTurn } from "../../src/peer/turn.ts";
import { RpcFailure } from "../../src/rpc.ts";

const grant = "c".repeat(64);
const seat = Seat({
  identity: {
    id: "home",
    kind: "claude",
    node: "away",
    account: "personal",
    tools: "native",
    access: "full",
    checksLogin: true,
  },
  revision: grant,
  slots: 1,
  nodeSlots: 2,
});
const ready = { kind: "seat", seat, busy: false } as const;
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
function fixture(...sequence: (Reply | "lost")[]) {
  const owner = new AbortController();
  const clock = new ManualClock(1);
  let live = true;
  const calls: Command[] = [];
  const request: typeof exchange = async (_rule, _source, cmd) => {
    calls.push(cmd);
    const next = sequence.shift();
    if (!next) throw new Error("Unexpected request after fixture replies ended");
    if (next === "lost") throw new RpcFailure("conflict", "The test receiver lost the reply");
    return next;
  };
  const shared = {
    ticket: { run: "r", thread: "t", task: "a", attempt: 1 },
    route: {
      key: "key",
      source: "work",
      rule: {
        origin: "https://other.invalid",
        node: "away",
        project: "test",
        profile: "home",
        kind: "claude",
        account: "personal",
        token: "f".repeat(64),
        workspace: "/project",
      },
    },
    clock,
    until: 60_000,
    permit: { signal: owner.signal, current: () => live },
  } as const;
  const start: RemoteTurn = { ...shared, mode: "start", grant, prompt: () => "task" };
  const observe: RemoteTurn = { ...shared, mode: "observe" };
  return {
    actions: () => calls.map((c) => c.action),
    send: () => remoteTurn(start, request),
    resume: () => remoteTurn(observe, request),
    stop: () => owner.abort(),
    revoke: () => {
      live = false;
    },
    async next() {
      await tick();
      clock.advance(5000);
      await tick();
    },
  };
}
// spec: DMN-1756
test("a lost reply and an unavailable read do not repeat a paid turn", async () => {
  const f = fixture(ready, "lost", "lost", { kind: "working" }, { kind: "done", text: "result" });
  const result = f.send();
  for (let n = 0; n < 3; n++) await f.next();
  expect(await result).toEqual({ kind: "done", text: "result" });
  expect(f.actions()).toEqual(["offer", "send", "read", "read", "read"]);
});
// spec: DMN-1756
test("restart only observes, including when a receipt has not arrived", async () => {
  const f = fixture({ kind: "missing" }, { kind: "working" }, { kind: "done", text: "result" });
  const result = f.resume();
  await f.next();
  await f.next();
  expect(await result).toEqual({ kind: "done", text: "result" });
  expect(f.actions()).toEqual(["read", "read", "read"]);
  const absent = fixture({ kind: "missing" }, { kind: "missing" }, { kind: "missing" });
  const missing = absent.resume();
  await absent.next();
  await absent.next();
  expect((await missing).kind).toBe("uncertain");
  expect(absent.actions()).toEqual(["read", "read", "read"]);
});
// spec: DMN-1756
test("no prompt after a changed grant, refused offer or disconnect before submission", async () => {
  for (const first of [
    { ...ready, busy: true },
    { ...ready, seat: { ...seat, revision: "a".repeat(64) } },
    { kind: "declined" },
    "lost",
  ] as const) {
    const f = fixture(first);
    expect((await f.send()).kind).toBe("refused");
    expect(f.actions()).toEqual(["offer"]);
  }
  const f = fixture(ready);
  const leaving = f.send();
  f.revoke();
  expect((await leaving).kind).toBe("refused");
  expect(f.actions()).toEqual(["offer"]);
});
// spec: DMN-1756
test("a lost result never turns a later refusal into permission to reassign", async () => {
  const f = fixture(ready, "lost", { kind: "busy" });
  const result = f.send();
  await f.next();
  expect((await result).kind).toBe("uncertain");
  const stopped = fixture(ready, { kind: "working" });
  const late = stopped.send();
  await tick();
  stopped.stop();
  expect((await late).kind).toBe("uncertain");
  await stopped.next();
  expect(stopped.actions()).toEqual(["offer", "send"]);
});

// spec: DMN-1761
test("a plain conversation cannot smuggle a commit into publication", async () => {
  const f = fixture(ready, { kind: "done", text: "success", commit: Commit("a".repeat(40)) });
  expect((await f.send()).kind).toBe("uncertain");
});
