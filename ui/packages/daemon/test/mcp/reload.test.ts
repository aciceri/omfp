// When a thread whose MCP servers changed may be restarted (fake thread hosts): only once its host runs with nothing
// under way and nothing waiting for the user; a card waiting for an answer holds the restart back. What changes while
// a host starts restarts it too.

import { afterEach, expect, test } from "bun:test";
import { installReload, reloadable } from "../../src/features/mcp/reload.ts";
import { answered, created, lifecycle, untilThread } from "../lifecycle/support.ts";
import { cleanup } from "../threads/support.ts";

afterEach(cleanup);

// spec: DMN-1097
test("a dialog, a waiting card or a host call holds an MCP restart back", async () => {
  const life = await lifecycle();
  const thread = await created(life, "hello");
  await answered(life.k, thread, 2);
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

// spec: DMN-1097
// spec: DMN-1213
test("a change landing while a thread's host starts restarts it once idle", async () => {
  const life = await lifecycle();
  let config = "before";
  installReload(life.k, "probe", async () => config);
  let starts = 0;
  life.k.threads.onEvent((_thread, event) => {
    if (event.kind !== "process" || event.state.state !== "starting") return;
    starts++;
    // After the host's init was built, before it runs: as a workspace's init files finishing meanwhile.
    config = "after";
  });
  const thread = await created(life, "hello");
  await answered(life.k, thread, 2);
  await untilThread(life.k, thread, "its restart", (t) => starts === 2 && t.hostState === "running");
  expect(starts).toBe(2);
});
