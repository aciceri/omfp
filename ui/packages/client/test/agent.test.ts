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
