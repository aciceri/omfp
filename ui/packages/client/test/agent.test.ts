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
