// The real stdio helper, an authenticated private socket and a revocable per-turn grant (DMN-1737).
import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { serve } from "../../src/capability.ts";
import { openBridge } from "../../src/native/bridge.ts";
import { connectBridge, WorkspaceTools } from "../../src/native/port.ts";
import { requests } from "../../src/native/requests.ts";
import { Endpoint } from "../../src/rpc.ts";
import { within } from "../kernel/support.ts";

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
  let frozen = false;
  const bridge = openBridge(async (tool) => {
    names.push(tool.name);
    if (tool.name === "omfp_call")
      frozen = Object.isFrozen(tool) && Object.isFrozen(tool.input) && Object.isFrozen(tool.input.args);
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
    expect(frozen).toBe(true);
  } finally {
    await mcp.close();
    await bridge.close();
  }
  expect(existsSync(bridge.config.env.OMFP_TOOL_SOCKET)).toBe(false);
});

// spec: DMN-1737
test("malformed JSON never reaches a tool and its caller knows nothing ran", async () => {
  let calls = 0;
  const bridge = openBridge(async () => String(++calls));
  const { OMFP_TOOL_SOCKET: unix, OMFP_TOOL_KEY: key } = bridge.config.env;
  try {
    bridge.enter(new AbortController().signal);
    const response = await fetch("http://localhost/tools", {
      unix,
      method: "POST",
      headers: { authorization: `Bearer ${key}` },
      body: "{",
    });
    expect(await response.json()).toMatchObject({
      isError: true,
      content: [{ type: "text", text: expect.stringContaining("Nothing ran") }],
    });
    expect(calls).toBe(0);
  } finally {
    await bridge.close();
  }
});

// spec: DMN-1737, DMN-1738
test("withdrawal crosses the worker port for pending calls only and cannot return a late result", async () => {
  const { port1, port2 } = new MessageChannel();
  const worker = new Endpoint(port1);
  const kernel = new Endpoint(port2);
  port1.onmessage = ({ data }) => worker.receive(data);
  port2.onmessage = ({ data }) => kernel.receive(data);
  const pending = Promise.withResolvers<string>();
  const entered = Promise.withResolvers<string>();
  const started: string[] = [];
  const cancelled: string[] = [];
  serve(kernel, WorkspaceTools, {
    invoke({ id, tool }) {
      started.push(id);
      if (tool.name === "omfp_catalog") return "ready";
      if (tool.name !== "omfp_call") throw new Error("This test only invokes an existing tool.");
      expect(Object.isFrozen(tool.input.args)).toBe(true);
      entered.resolve(id);
      return pending.promise;
    },
    cancel(id) {
      cancelled.push(id);
      pending.resolve("private late result");
      return null;
    },
  });
  const bridge = connectBridge(worker);
  const mcp = peer(bridge);
  try {
    await expect(
      worker.call("kernel.native_tool", { id: "bad", tool: { name: "omfp_catalog" } }),
    ).rejects.toMatchObject({
      code: "bad_request",
    });
    expect(started).toEqual([]);
    const leave = bridge.enter(new AbortController().signal);
    const catalog = await mcp.ask("tools/call", { name: "omfp_catalog", arguments: {} });
    expect(catalog.content).toEqual([{ type: "text", text: "ready" }]);
    const call = mcp.ask("tools/call", {
      name: "omfp_call",
      arguments: { name: "review", activation: crypto.randomUUID(), args: { files: ["index.ts"] } },
    });
    const id = await within("the tool call to reach the kernel", entered.promise);
    leave();
    const answer = await within("the cancelled call to finish", call);
    expect(started).toHaveLength(2);
    expect(started[0]).not.toBe(id);
    expect(cancelled).toEqual([id]);
    expect(answer.isError).toBe(true);
    expect(JSON.stringify(answer)).not.toContain("private late result");
  } finally {
    pending.resolve("closed");
    worker.close();
    kernel.close();
    port1.close();
    port2.close();
    await mcp.close();
    await bridge.close();
  }
}, 15000);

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
