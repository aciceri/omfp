// The operations of one agent generation (DMN-1726).
import { expect, test } from "bun:test";
import { complete, offer, offered, readyWithOperations } from "../../src/agent/offer.ts";
import { Operations, Queue, Sessions } from "../../src/agent/operations.ts";
import { Endpoint } from "../../src/rpc.ts";

// spec: DMN-1726
test("only installed operations belong to this startup, independent of later installs or earlier generations", () => {
  const ready = { sessionId: "session", sessionFile: "file", resumed: true };
  const endpoint = new Endpoint({ postMessage: () => {} });
  const absent = offered(readyWithOperations(endpoint, ready), complete);
  endpoint.handle(Sessions.tree.name, () => null);
  const startup = readyWithOperations(endpoint, ready);
  const next = structuredClone(startup);
  const present = offered(next, complete);
  expect(Object.isFrozen(startup.operations)).toBe(true);
  Reflect.set(next.operations, "length", 0);
  expect(absent.methods).toEqual([]);
  expect(present.methods).toEqual(["thread.tree"]);
  expect(Object.isFrozen(present.methods)).toBe(true);
  expect(() => absent.require(Sessions.tree.name)).toThrow("Nothing changed");
  present.require(Sessions.tree.name);
  expect(present.has("compact")).toBe(false);
  expect(() => offered({ ...ready, operations: [], takesDuringTurn: "yes" }, complete)).toThrow("invalid");
  expect(present.has("tree")).toBe(true);
  expect(offered(ready, complete).has("tree")).toBe(true);
  for (const operations of [null, ["invalid"], [Sessions.tree.name, Sessions.tree.name], Array(23).fill("a")]) {
    expect(() => offered({ ...ready, operations }, complete)).toThrow("invalid");
  }
});

// spec: DMN-1778
test("a worker may narrow its adapter's offer but cannot add controls or impersonate a legacy host", () => {
  const ready = { sessionId: "s", sessionFile: "f", resumed: false };
  const limited = offer(Object.values(Queue).map((op) => op.name));
  const subset = { ...ready, operations: [Queue.queueRemove.name] };
  expect(offered(subset, limited).methods).toEqual(["thread.queue.remove"]);
  expect(offered({ ...ready, operations: [] }, complete).methods).toEqual([]);
  for (const reply of [undefined, null, {}, { ...ready, operations: Array(1) }, { ...ready, operations: undefined }])
    expect(() => offered(reply, complete)).toThrow("invalid");
  for (const reply of [ready, { ...subset, takesDuringTurn: true }, { ...ready, operations: [Sessions.tree.name] }])
    expect(() => offered(reply, limited)).toThrow("invalid");
});

// spec: DMN-1778
test("a complete install can report every handler and steering, but even one malformed session field stops startup", () => {
  const ready = {
    sessionId: "s",
    sessionFile: "f",
    resumed: true,
    operations: Object.values(Operations).map((op) => op.name),
    takesDuringTurn: true,
  };
  const all = offered(ready, complete);
  expect(all.methods).toContain("thread.steer");
  expect(all.methods).toEqual(complete.methods);
  for (const key of ["sessionId", "sessionFile", "resumed"])
    expect(() => offered({ ...ready, [key]: null }, complete)).toThrow("invalid");
});
