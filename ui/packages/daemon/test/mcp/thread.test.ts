// MCP in a real pi session (in process, faux model): the workspace's servers are connected through pi's MCP
// extension, their tools are declared to the model, and the host reports and reconnects them for the kernel.

import { afterEach, beforeEach, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { McpThreadMethods, type ThreadMcpState } from "../../src/features/mcp/servers.ts";
import { historyEvent } from "../../src/pi/adapter.ts";
import type { ThreadHostContext } from "../../src/pi/feature.ts";
import { mcpFeature } from "../../src/pi/features/mcp.ts";
import { bindThreadSession, createThreadSession } from "../../src/pi/session.ts";
import { Endpoint } from "../../src/rpc.ts";
import { AgentTelemetry } from "../../src/telemetry/agent.ts";
import { within } from "../kernel/support.ts";
import { PiSandbox, summary } from "../thread/support.ts";
import { FIXTURE, writeMcpConfig } from "./support.ts";

const SCRIPT = fileURLToPath(new URL("./faux-mcp.ts", import.meta.url));

let sandbox: PiSandbox;
let session: AgentSession | undefined;

beforeEach(() => {
  sandbox = new PiSandbox();
});

afterEach(() => {
  session?.dispose();
  session = undefined;
  sandbox.dispose();
});

/** A session of the sandbox with the MCP feature attached, and the kernel's side of its port. */
async function started(): Promise<{ session: AgentSession; kernel: Endpoint; transcript: () => string[] }> {
  const kernel: Endpoint = new Endpoint({ postMessage: (message) => queueMicrotask(() => endpoint.receive(message)) });
  const endpoint: Endpoint = new Endpoint({ postMessage: (message) => queueMicrotask(() => kernel.receive(message)) });
  const host: ThreadHostContext = {
    init: sandbox.init(SCRIPT),
    endpoint,
    emit: () => {},
    callKernel: () => Promise.reject(new Error("no kernel.call here")),
    session: () => created,
    telemetry: new AgentTelemetry(
      sandbox.init(SCRIPT),
      () => undefined,
      () => [],
    ),
  };
  const { session: created, ready } = await createThreadSession(host, [mcpFeature]);
  session = created;
  await bindThreadSession(created, (error) => {
    throw new Error(error.error);
  });
  await mcpFeature.attach?.(host);
  /** The conversation as a window gets it (pi's `system` messages, e.g. the MCP servers section, left out). */
  const transcript = () => {
    const history = historyEvent(ready, created.messages);
    return history.kind === "history" ? summary(history.messages) : [];
  };
  return { session: created, kernel, transcript };
}

// spec: DMN-1091, DMN-1340
test("the agent calls a tool of the workspace's server and the host reports the server connected", async () => {
  writeMcpConfig(sandbox.root, { fixture: FIXTURE, off: { command: "true", enabled: false } });
  const { session, kernel, transcript } = await started();

  await session.prompt("Echo hi");

  expect(transcript()).toEqual([
    "user: Echo hi",
    'assistant: call mcp__fixture__echo {"text":"hi"}',
    "toolResult: echo: hi",
    "assistant: The server said echo: hi.",
  ]);
  expect(await kernel.call(McpThreadMethods.servers, {})).toEqual({
    fixture: { state: "connected", tools: 2 },
  } satisfies ThreadMcpState);
});

// spec: DMN-1093
test("reconnecting a server connects it again in the running session; an unknown one is not_found", async () => {
  writeMcpConfig(sandbox.root, { fixture: FIXTURE });
  const { session, kernel } = await started();
  await session.prompt("Echo hi");

  expect(await kernel.call(McpThreadMethods.reconnect, { name: "fixture" })).toEqual({
    fixture: { state: "connected", tools: 2 },
  });
  await expect(kernel.call(McpThreadMethods.reconnect, { name: "missing" })).rejects.toMatchObject({
    code: "not_found",
  });
  expect(await kernel.call(McpThreadMethods.reconnect, {})).toEqual({ fixture: { state: "connected", tools: 2 } });
});

// spec: DMN-1340
test("a server that cannot start is reported failed with its error and its stderr", async () => {
  writeMcpConfig(sandbox.root, {
    broken: { command: process.execPath, args: ["-e", "process.exit(3)"] },
    crash: { ...FIXTURE, env: { FIXTURE_MODE: "crash" } },
  });
  const { kernel } = await started();

  const states = (await kernel.call(McpThreadMethods.reconnect, {})) as ThreadMcpState;
  expect(states.broken?.state).toBe("failed");
  expect(states.broken?.error).toBeString();
  expect(states.crash?.state).toBe("failed");
  expect(states.crash?.error).toContain("fixture: BOOM_TOKEN is not set");
});

// spec: DMN-1340
test("a server the session started is connecting until it answers, never configured", async () => {
  writeMcpConfig(sandbox.root, {
    silent: { ...FIXTURE, env: { FIXTURE_MODE: "silent" } },
    off: { command: "true", enabled: false },
  });
  const { kernel } = await started();

  expect(await kernel.call(McpThreadMethods.servers, {})).toEqual({ silent: { state: "connecting" } });
});

// spec: DMN-1340
test("a server whose connection closes is reported failed, not configured", async () => {
  writeMcpConfig(sandbox.root, { drop: { ...FIXTURE, env: { FIXTURE_MODE: "drop" } } });
  const { kernel } = await started();

  const closed = async () => {
    for (;;) {
      const states = (await kernel.call(McpThreadMethods.servers, {})) as ThreadMcpState;
      if (states.drop?.state === "failed") return states.drop;
      await Bun.sleep(10);
    }
  };
  expect(await within("the server's connection to close", closed())).toMatchObject({
    state: "failed",
    tools: 2,
    error: "the connection closed",
  });
});
