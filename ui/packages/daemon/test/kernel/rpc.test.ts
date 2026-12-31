// The host port's failures (rpc.ts): a protocol failure keeps its code and its details across the port, so the caller
// on the other side (an agent's `kernel.call`, the kernel calling a host) can recover from it.

import { expect, test } from "bun:test";
import { hostFailure, ProtocolError, toErrorBody } from "../../src/kernel/errors.ts";
import { Endpoint, RpcFailure } from "../../src/rpc.ts";

/** Two endpoints wired to each other, as the kernel and a host are through a worker's port. */
function connected(): { caller: Endpoint; callee: Endpoint } {
  // A real worker clones before postMessage returns. Only the delivery is asynchronous.
  function deliver(receiver: Endpoint, message: unknown): void {
    const copy = structuredClone(message);
    queueMicrotask(() => expect(receiver.receive(copy)).toBe(true));
  }
  const caller: Endpoint = new Endpoint({ postMessage: (message) => deliver(callee, message) });
  const callee: Endpoint = new Endpoint({ postMessage: (message) => deliver(caller, message) });
  return { caller, callee };
}

test("a protocol failure crosses the port with its code and details", async () => {
  const { caller, callee } = connected();
  callee.handle("threads.create", () => {
    throw new ProtocolError({ code: "omp_error", message: "prompt refused", details: { threadId: "t1" } });
  });
  const failure = await caller.call("threads.create", {}).then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(failure).toBeInstanceOf(RpcFailure);
  if (!(failure instanceof RpcFailure)) return;
  expect([failure.code, failure.message, failure.details]).toEqual(["omp_error", "prompt refused", { threadId: "t1" }]);
  // Back on the kernel's side, the window gets the same error body.
  expect(toErrorBody(failure)).toEqual({ code: "omp_error", message: "prompt refused", details: { threadId: "t1" } });
});

test("a failure without details crosses the port without them, an unexpected error becomes internal", async () => {
  const { caller, callee } = connected();
  callee.handle("plain", () => {
    throw new RpcFailure("not_found", "no such thing");
  });
  callee.handle("crash", () => {
    throw new TypeError("boom");
  });
  const plain = await caller.call("plain", null).catch((error: unknown) => error);
  expect(plain instanceof RpcFailure && [plain.code, plain.details]).toEqual(["not_found", undefined]);
  expect(toErrorBody(plain)).toEqual({ code: "not_found", message: "no such thing" });
  const crash = await caller.call("crash", null).catch((error: unknown) => error);
  expect(crash instanceof RpcFailure && [crash.code, crash.message]).toEqual(["internal", "boom"]);
});

// spec: DMN-1715
test("a malformed frame is refused whole, and the call it names still waits", async () => {
  const caller = new Endpoint({ postMessage: () => {} });
  const waiting = caller.call("anything", null);
  // The call's id is 1. Each frame lacks one thing its kind carries, the rest being right: a frame is refused for any
  // one of them, not only when all are wrong.
  for (const frame of [
    { rpc: "result", id: 1, ok: false },
    { rpc: "result", id: 1, ok: false, error: { code: "conflict" } },
    { rpc: "result", id: 1, ok: false, error: { message: "taken" } },
    { rpc: "result", id: "1", ok: true, value: null },
    { rpc: "notice" },
    { rpc: "call", id: "1", method: "anything" },
    { rpc: "call", id: 1, method: 5 },
  ]) {
    expect(() => caller.receive(frame)).toThrow(`malformed "${frame.rpc}" frame`);
  }
  // A frame that is one is taken, and says so.
  expect(caller.receive({ rpc: "notice", name: "nobody listens", payload: null })).toBe(true);
  expect(caller.receive("no frame of this protocol")).toBe(false);
  const result = { rpc: "result", id: 1, ok: true, value: "late" };
  expect(caller.receive(result)).toBe(true);
  expect(caller.receive(result)).toBe(true);
  expect(await waiting).toBe("late");
});

// spec: PRT-635
test("a call that was sent and not answered fails with its effect unknown; one never sent does not", async () => {
  const unanswered = new Endpoint({ postMessage: () => {} });
  const late: unknown = await unanswered.call("slow", null, 5).catch((error: unknown) => error);
  const cut = unanswered.call("cut", null).catch((error: unknown) => error);
  unanswered.close();
  const never: unknown = await unanswered.call("after", null).catch((error: unknown) => error);
  for (const [failure, details] of [
    [late, { effect: "unknown" }],
    [await cut, { effect: "unknown" }],
    [never, undefined],
  ] as const) {
    expect(failure instanceof RpcFailure && failure.details).toEqual(details);
  }
  // As a window gets a thread's failed call: the mark stays under the thread's code.
  expect(toErrorBody(hostFailure(late, "thread_failed"))).toEqual({
    code: "thread_failed",
    message: "slow did not answer within 5 ms",
    details: { effect: "unknown" },
  });
});

// spec: DMN-2119, PRT-635
test("a draining worker can acknowledge shutdown but can no longer request delivery", async () => {
  const sent: unknown[] = [];
  const host = new Endpoint({ postMessage: (frame) => sent.push(frame) });
  expect(host.canCall).toBe(true);
  const delivery = () => host.call("thread.events.delivered", null, 100).catch((error: unknown) => error);
  const pending = delivery();
  host.refuseCalls({ code: "closed", message: "the host is stopping" });
  expect(host.connected).toBe(true);
  expect(host.canCall).toBe(false);
  const interrupted = await pending;
  const unsent = await delivery();
  expect(interrupted instanceof RpcFailure && [interrupted.code, interrupted.details]).toEqual([
    "closed",
    { effect: "unknown" },
  ]);
  expect(unsent instanceof RpcFailure && [unsent.code, unsent.details]).toEqual(["closed", undefined]);
  host.notify("host.drained", null);
  host.close();
  expect(host.connected).toBe(false);
  expect(host.canCall).toBe(false);
  host.notify("late", null);
  expect(sent).toHaveLength(2);
  expect(sent[0]).toMatchObject({ rpc: "call", method: "thread.events.delivered" });
  expect(sent[1]).toMatchObject({ rpc: "notice", name: "host.drained" });
});

// spec: DMN-1788, PRT-635
test("the port refused the request before dispatch, or refused the reply after the operation ran", async () => {
  const { caller, callee } = connected();
  let calls = 0;
  callee.handle("write", () => (++calls === 1 ? () => {} : calls));
  const unsent = await caller.call("write", () => {}, 50).catch(toErrorBody);
  expect(unsent).toEqual({
    code: "internal",
    message: "write was not sent. The worker port could not copy the message. Check the request before retrying.",
  });
  expect(calls).toBe(0);
  const sent = await caller.call("write", null, 50).catch(toErrorBody);
  expect(sent).toEqual({
    code: "internal",
    message:
      "The reply to write was lost. The worker port could not copy the message. Check the outcome before retrying.",
    details: { effect: "unknown" },
  });
  expect(calls).toBe(1);
  expect(await caller.call("write", null, 50)).toBe(2);
  caller.close(); // No pending promise from the rejected clone can be left to fail here.
});

// spec: DMN-1788, PRT-635
test("a port refusing a valid request does not report a copy error or expose native error text", async () => {
  const endpoint = new Endpoint({
    postMessage() {
      throw new DOMException("private frame data", "InvalidStateError");
    },
  });
  expect(await endpoint.call("write", null, 50).catch(toErrorBody)).toEqual({
    code: "internal",
    message: "write was not sent. The worker port refused the message. Check the request before retrying.",
  });
  endpoint.close();
});

// spec: DMN-1788, PRT-635
test("a broken return path cannot strand other calls or execute new ones", async () => {
  let sends = 0;
  const endpoint = new Endpoint({
    postMessage: () => {
      if (++sends > 1) throw new Error("private frame data");
    },
  });
  const pending = endpoint.call("unanswered", null, 100).catch((error: unknown) => error);
  let ran = 0;
  endpoint.handle("write", () => ++ran);
  const frame = { rpc: "call", id: 2, method: "write", params: null };
  expect(endpoint.receive(frame)).toBe(true);
  const failure = await pending;
  expect(failure instanceof RpcFailure && [failure.code, failure.details]).toEqual(["closed", { effect: "unknown" }]);
  expect(String(failure)).not.toContain("private frame data");
  expect(endpoint.connected).toBe(false);
  expect(endpoint.receive(frame)).toBe(true);
  expect(ran).toBe(1);
  expect(sends).toBe(3);
});
