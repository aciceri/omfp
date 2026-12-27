// Agent capabilities at both index boundaries, including mixed client versions (PRT-638).
import { expect, test } from "bun:test";
import { decodeIndexSnapshot, decodeServerFrame } from "../src/decode.ts";

// spec: PRT-638
test("an absent, empty or extended list works in both index shapes, an ill-formed one never becomes unrestricted", () => {
  function accepted(agentMethods: unknown) {
    const thread = { id: "t", ...(agentMethods === undefined ? {} : { agentMethods }) };
    return [
      decodeIndexSnapshot({ workspaces: [], threads: [thread] }).ok,
      decodeServerFrame({
        type: "event",
        topic: "index",
        epoch: "e",
        seq: 1,
        event: { kind: "thread_upserted", thread },
      }).ok,
    ];
  }
  for (const list of [undefined, [], ["thread.tree", "future.operation"]]) expect(accepted(list)).toEqual([true, true]);
  for (const bad of [null, "thread.compact", [""], [false], ["x".repeat(129)], Array(129).fill("a")])
    expect(accepted(bad)).toEqual([false, false]);
});

// spec: PRT-639
test("native summaries require both a complete identity and explicit controls", () => {
  const harness = {
    id: "Work",
    kind: "claude",
    account: "office",
    access: "supervised",
    tools: "native",
    node: "local",
    checksLogin: true,
  };
  const snapshot = (thread: object) =>
    decodeIndexSnapshot({ workspaces: [], threads: [{ id: "thread", ...thread }] }).ok;
  expect(snapshot({ harness, agentMethods: [] })).toBe(true);
  expect(snapshot({ harness })).toBe(false);
  for (const edit of [{ access: "default" }, { node: "" }, { checksLogin: undefined }, { kind: "unknown" }])
    expect(snapshot({ harness: { ...harness, ...edit }, agentMethods: [] })).toBe(false);
});

// spec: PRT-648
test("a handoff reference belongs to a user-created thread and cannot point to itself", () => {
  const read = (createdBy: unknown) =>
    decodeIndexSnapshot({ workspaces: [], threads: [{ id: "current", provenance: { createdBy } }] });
  expect(read({ kind: "user" }).ok).toBe(true);
  const input = { kind: "user", handoffFrom: "earlier" };
  const result = read(input);
  input.handoffFrom = "changed";
  if (!result.ok) throw new Error("Missing linked thread");
  expect(result.value.threads[0]?.provenance.createdBy).toEqual({ kind: "user", handoffFrom: "earlier" });
  for (const handoffFrom of ["current", null, ["earlier"], "../file", {}])
    expect(read({ kind: "user", handoffFrom }).ok).toBe(false);
  expect(read({ kind: "thread", threadId: "id", handoffFrom: "earlier" }).ok).toBe(false);
});
