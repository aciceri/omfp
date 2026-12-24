// The operations of one agent generation (DMN-1726).
import { expect, test } from "bun:test";
import { offered, readyWithOperations } from "../../src/agent/offer.ts";
import { Sessions } from "../../src/agent/operations.ts";
import { Endpoint } from "../../src/rpc.ts";

// spec: DMN-1726
test("only installed operations belong to this startup, independent of later installs or earlier generations", () => {
  const ready = { sessionId: "session", sessionFile: "file", resumed: true };
  const endpoint = new Endpoint({ postMessage: () => {} });
  const absent = offered(readyWithOperations(endpoint, ready));
  endpoint.handle(Sessions.tree.name, () => null);
  const next = readyWithOperations(endpoint, ready);
  const present = offered(next);
  next.operations.length = 0;
  expect(absent.methods).toEqual([]);
  expect(present.methods).toEqual(["thread.tree"]);
  expect(Object.isFrozen(present.methods)).toBe(true);
  expect(() => absent.require(Sessions.tree.name)).toThrow("Nothing changed");
  present.require(Sessions.tree.name);
  expect(present.has("compact")).toBe(false);
  expect(() => offered({ operations: [], takesDuringTurn: "yes" })).toThrow("invalid");
  expect(present.has("tree")).toBe(true);
  expect(offered(ready).has("tree")).toBe(true);
  for (const operations of [null, ["invalid"], [Sessions.tree.name, Sessions.tree.name], Array(23).fill("a")]) {
    expect(() => offered({ operations })).toThrow("invalid");
  }
});
