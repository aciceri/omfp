// When a thread whose MCP servers changed may be restarted (fake thread hosts): only once its host runs with nothing
// under way and nothing waiting for the user; a running subagent (it lives in the thread's worker) or a card waiting
// for an answer holds the restart back.

import { afterEach, expect, test } from "bun:test";
import { reloadable } from "../../src/features/mcp/reload.ts";
import { answered, created, lifecycle } from "../lifecycle/support.ts";
import { cleanup } from "../threads/support.ts";

afterEach(cleanup);

// spec: DMN-1097
test("a running subagent, a dialog, a waiting card, a live call or a host call holds an MCP restart back", async () => {
  const life = await lifecycle();
  const thread = await created(life, "hello");
  await answered(life.k, thread, 2);
  expect(reloadable(life.k, thread)).toBe(true);

  const subagent = { id: "sub", agent: "task", agentSource: "bundled" as const, index: 0 };
  thread.push({ kind: "subagent_lifecycle", payload: { ...subagent, status: "started" } });
  expect(thread.state.settled).toBe(true);
  expect(reloadable(life.k, thread)).toBe(false);
  thread.push({ kind: "subagent_lifecycle", payload: { ...subagent, status: "completed" } });
  expect(reloadable(life.k, thread)).toBe(true);

  thread.push({
    kind: "pi",
    event: {
      type: "tool_execution_update",
      toolCallId: "card-1",
      toolName: "omfp_card",
      partialResult: { content: [], details: { status: "waiting" } },
    },
  });
  expect(reloadable(life.k, thread)).toBe(false);
  thread.push({
    kind: "pi",
    event: { type: "tool_execution_end", toolCallId: "card-1", toolName: "omfp_card", isError: false },
  });
  expect(reloadable(life.k, thread)).toBe(true);

  thread.push({
    kind: "interaction",
    request: { method: "confirm", id: "dialog", title: "Sure?", message: "Really?" },
  });
  expect(reloadable(life.k, thread)).toBe(false);
  thread.push({ kind: "interaction_cancelled", id: "dialog" });
  expect(reloadable(life.k, thread)).toBe(true);

  // A stopped process ends a live voice call.
  thread.push({ kind: "live_session", owner: { client: "test", connection: 1 } });
  expect(reloadable(life.k, thread)).toBe(false);
  thread.push({ kind: "live_session", owner: null });
  expect(reloadable(life.k, thread)).toBe(true);

  // A call of its host in flight (`thread.bash`, a `!command` of the composer): its result would be lost.
  const held = thread.call("test.hold", null);
  // The call is in flight once its host is known running: `call` awaited the same `start` first.
  await thread.start();
  expect(thread.calls).toBe(1);
  expect(reloadable(life.k, thread)).toBe(false);
  await thread.call("test.release", null);
  await held;
  expect(reloadable(life.k, thread)).toBe(true);

  thread.stop();
  expect(reloadable(life.k, thread)).toBe(false);
});
