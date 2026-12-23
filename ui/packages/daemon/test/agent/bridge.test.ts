// The real stdio helper, an authenticated private socket and a revocable per-turn grant (DMN-1737).
import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { openBridge } from "../../src/native/bridge.ts";
import { requests } from "../../src/native/requests.ts";

function peer(bridge: ReturnType<typeof openBridge>) {
  const { command, args, env } = bridge.config;
  return requests(
    { command: [command, ...args], cwd: process.cwd(), env },
    () => {
      throw new Error("The client should receive responses only.");
    },
    "jsonrpc",
  );
}

// spec: DMN-1737
test("only the correct helper in a live turn can invoke a parsed tool", async () => {
  const names: string[] = [];
  const bridge = openBridge(async (tool) => {
    names.push(tool.name);
    return "done";
  });
  const mcp = peer(bridge);
  try {
    const discovery = await mcp.ask("server/discover", {});
    expect(discovery).toMatchObject({ resultType: "complete", supportedVersions: ["2026-07-28"] });
    const list = await mcp.ask("tools/list", {});
    expect(list.tools).toHaveLength(3);
    await bridge.ready();
    const params = {
      name: "omfp_call",
      arguments: { name: "review", activation: crypto.randomUUID(), args: { file: "test.ts" } },
    };
    expect(await mcp.ask("tools/call", params)).toMatchObject({ isError: true });
    const stop = new AbortController();
    const finish = bridge.enter(stop.signal);
    expect(
      await mcp.ask("tools/call", { ...params, arguments: { ...params.arguments, threadId: "another" } }),
    ).toMatchObject({ isError: true });
    expect(await mcp.ask("tools/call", { ...params, arguments: { name: "review" } })).toMatchObject({ isError: true });
    const invalid = await fetch("http://localhost/tools", {
      unix: bridge.config.env.OMFP_TOOL_SOCKET,
      method: "POST",
      body: JSON.stringify(params),
    });
    expect(invalid.status).toBe(403);
    expect(await mcp.ask("tools/call", params)).toMatchObject({
      resultType: "complete",
      content: [{ type: "text", text: "done" }],
    });
    stop.abort();
    expect(await mcp.ask("tools/call", params)).toMatchObject({ isError: true });
    finish();
    expect(names).toEqual(["omfp_call"]);
  } finally {
    await mcp.close();
    await bridge.close();
  }
  expect(existsSync(bridge.config.env.OMFP_TOOL_SOCKET)).toBe(false);
});

// spec: DMN-1737
test("an older client can initialize, and retiring the turn aborts a pending call without disclosing its exception", async () => {
  const begun = Promise.withResolvers<void>();
  const bridge = openBridge(async (_, signal) => {
    begun.resolve();
    await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
    throw new Error("private diagnostic");
  });
  const mcp = peer(bridge);
  try {
    expect(await mcp.ask("initialize", { protocolVersion: "2025-06-18" })).toHaveProperty(
      "protocolVersion",
      "2025-06-18",
    );
    await mcp.ask("tools/list", {});
    const leave = bridge.enter(new AbortController().signal);
    const reply = mcp.ask("tools/call", {
      name: "omfp_eval",
      arguments: { activation: crypto.randomUUID(), name: "board", code: "return 1" },
    });
    await begun.promise;
    leave();
    const result = await reply;
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).not.toContain("private diagnostic");
  } finally {
    await mcp.close();
    await bridge.close();
  }
});
