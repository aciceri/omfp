// MCP in a real pi session (in process, faux model): the workspace's servers are connected through pi's MCP
// extension, their tools are declared to the model, and the host reports and reconnects them for the kernel. The
// feature's reconnect waits run on a manual timer the tests fire, so no test waits for a backoff.

import { afterEach, beforeEach, expect, test } from "bun:test";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { McpThreadMethods, type ThreadMcpState, type ThreadServerState } from "../../src/features/mcp/servers.ts";
import { historyEvent } from "../../src/pi/adapter.ts";
import type { ThreadHostContext } from "../../src/pi/feature.ts";
import { createMcpFeature, type McpReconnectTimer } from "../../src/pi/features/mcp.ts";
import { bindThreadSession, createThreadSession } from "../../src/pi/session.ts";
import { Endpoint } from "../../src/rpc.ts";
import { AgentTelemetry } from "../../src/telemetry/agent.ts";
import { within } from "../kernel/support.ts";
import { PiSandbox, summary } from "../thread/support.ts";
import { FIXTURE, writeMcpConfig } from "./support.ts";

const SCRIPT = fileURLToPath(new URL("./faux-mcp.ts", import.meta.url));

/** Reconnect waits the test fires by hand, in the order they were scheduled. */
class ManualTimer implements McpReconnectTimer {
  readonly pending: { delayMs: number; fire: () => void }[] = [];

  schedule(delayMs: number, fire: () => void): () => void {
    const entry = { delayMs, fire };
    this.pending.push(entry);
    return () => {
      const at = this.pending.indexOf(entry);
      if (at >= 0) this.pending.splice(at, 1);
    };
  }

  /** The waits scheduled now, in milliseconds. */
  delays(): number[] {
    return this.pending.map((entry) => entry.delayMs);
  }

  /** Ends the oldest wait at once. */
  fireNext(): void {
    const entry = this.pending.shift();
    if (entry === undefined) throw new Error("no reconnect is scheduled");
    entry.fire();
  }
}

let sandbox: PiSandbox;
let session: AgentSession | undefined;
let timer: ManualTimer;

beforeEach(() => {
  sandbox = new PiSandbox();
  timer = new ManualTimer();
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
  const feature = createMcpFeature({ timer });
  const { session: created, ready } = await createThreadSession(host, [feature]);
  session = created;
  await bindThreadSession(created, (error) => {
    throw new Error(error.error);
  });
  await feature.attach?.(host);
  /** The conversation as a window gets it (pi's `system` messages, e.g. the MCP servers section, left out). */
  const transcript = () => {
    const history = historyEvent(ready, created.messages);
    return history.kind === "history" ? summary(history.messages) : [];
  };
  return { session: created, kernel, transcript };
}

// spec: DMN-1091, DMN-1650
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

// spec: DMN-1650
test.each([["2026-07-28"], ["auto"]] as const)(
  "reports a stateless HTTP server connected in %s mode",
  async (protocol) => {
    const methods: string[] = [];
    const discovering = Promise.withResolvers<void>();
    const replyToDiscover = Promise.withResolvers<void>();
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        if (request.method !== "POST") return new Response(null, { status: 405 });
        const message = (await request.json()) as {
          id: number;
          method: string;
          params?: { arguments?: { text?: string } };
        };
        methods.push(message.method);
        const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id: message.id, result });
        const reject = (reason: string) =>
          Response.json({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: reason } });
        if (message.method === "initialize") return reject("use server/discover instead");
        if (
          request.headers.get("mcp-method") !== message.method ||
          request.headers.get("mcp-protocol-version") !== "2026-07-28"
        ) {
          return reject("missing stateless headers");
        }
        if (message.method === "server/discover") {
          discovering.resolve();
          await replyToDiscover.promise;
          return reply({ supportedVersions: ["2026-07-28"], capabilities: { tools: {} } });
        }
        if (message.method === "tools/list") {
          return reply({
            tools: [
              {
                name: "echo",
                inputSchema: {
                  type: "object",
                  properties: { text: { type: "string", "x-mcp-header": "Text" } },
                  required: ["text"],
                },
              },
              { name: "fail", inputSchema: { type: "object", properties: {} } },
            ],
          });
        }
        if (message.method === "tools/call") {
          const text = message.params?.arguments?.text;
          if (
            request.headers.get("mcp-name") !== "echo" ||
            text === undefined ||
            request.headers.get("mcp-param-text") !== text
          ) {
            return reject("missing tool headers");
          }
          return reply({ content: [{ type: "text", text: `echo: ${text}` }] });
        }
        return reject(`method not found: ${message.method}`);
      },
    });
    try {
      writeMcpConfig(sandbox.root, { fixture: { url: `http://127.0.0.1:${server.port}/mcp`, protocol } });
      const { session, kernel, transcript } = await started();
      await within("the server to receive discovery", discovering.promise);
      const duringDiscovery = await kernel.call(McpThreadMethods.servers, {});
      replyToDiscover.resolve();

      await session.prompt("Echo hi");

      expect(methods).toEqual([
        ...(protocol === "auto" ? ["initialize"] : []),
        "server/discover",
        "tools/list",
        "tools/call",
      ]);
      expect(transcript()).toContain("toolResult: echo: hi");
      expect(duringDiscovery).toEqual({ fixture: { state: "connecting" } });
      expect(await kernel.call(McpThreadMethods.servers, {})).toEqual({ fixture: { state: "connected", tools: 2 } });
    } finally {
      replyToDiscover.resolve();
      await server.stop(true);
    }
  },
);

// spec: AGT-528
test("Codemode waits for a named direct MCP tool but not for unrelated discovery", async () => {
  const first = { listing: Promise.withResolvers<void>(), finish: Promise.withResolvers<void>() };
  const second = { listing: Promise.withResolvers<void>(), finish: Promise.withResolvers<void>() };
  const calls: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const { id, method } = (await request.json()) as { id: number; method: string };
      const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
      if (method === "server/discover") {
        return reply({ supportedVersions: ["2026-07-28"], capabilities: { tools: {} } });
      }
      if (method === "tools/list") {
        const gate = new URL(request.url).pathname === "/first" ? first : second;
        gate.listing.resolve();
        await gate.finish.promise;
        return reply({ tools: [{ name: "echo", inputSchema: { type: "object", properties: {} } }] });
      }
      if (method === "tools/call") {
        calls.push(`${new URL(request.url).pathname}:${request.headers.get("mcp-name")}`);
        return reply({ content: [{ type: "text", text: "echo from the slow server" }] });
      }
      return Response.json({ jsonrpc: "2.0", id, error: { code: -32601, message: `unknown method ${method}` } });
    },
  });
  try {
    writeMcpConfig(sandbox.root, {
      "slow-fixture": { url: `http://127.0.0.1:${server.port}/first`, protocol: "2026-07-28" },
      other: { url: `http://127.0.0.1:${server.port}/second`, protocol: "2026-07-28" },
    });
    const { session, transcript } = await started();
    await within("both MCP tool listings to start", Promise.all([first.listing.promise, second.listing.promise]));

    const tool = "mcp__slow_fixture__echo";
    const waiting = Promise.withResolvers<string>();
    const unsubscribe = session.subscribe((event) => {
      if (event.type !== "tool_execution_update" || event.toolName !== "codemode") return;
      const details = event.partialResult.details as { calls?: { name: string; status: string }[] };
      if (details.calls?.some((call) => call.name === tool && call.status === "running")) waiting.resolve("waiting");
    });
    // Leave both servers gated through Pi's bounded first-prompt wait. The script must finish the
    // unrelated lookup and reach its nested call before either tools/list response is released.
    const prompt = session.prompt(`Codemode: text(await api("read")); return await tools.${tool}({});`);
    try {
      expect(
        await within(
          "the script to reach the pending MCP tool",
          Promise.race([
            waiting.promise,
            prompt.then(() => transcript().findLast((line) => line.startsWith("toolResult: Script"))),
          ]),
          undefined,
          20_000,
        ),
      ).toBe("waiting");
      expect(calls).toEqual([]);
    } finally {
      unsubscribe();
      first.finish.resolve();
      await within("the Codemode MCP prompt to finish", prompt);
    }
    expect(calls).toEqual(["/first:echo"]);
    const result = transcript().findLast((line) => line.startsWith("toolResult: Script"));
    expect(result).toStartWith("toolResult: Script completed");
    expect(result).toContain("read(");
    expect(result).toContain("echo from the slow server");
    expect(session.getActiveToolNames()).toContain(tool);
  } finally {
    first.finish.resolve();
    second.finish.resolve();
    await server.stop(true);
  }
}, 30_000);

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

// spec: DMN-1650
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

// spec: DMN-1650
test.each([
  ["auto", "unsupported client capabilities"],
  ["2026-07-28", "Method not found: server/discover"],
] as const)("reports the relevant handshake rejection in %s mode with stderr", async (protocol, error) => {
  writeMcpConfig(sandbox.root, { fixture: { ...FIXTURE, protocol, env: { FIXTURE_MODE: "reject-initialize" } } });
  const { kernel } = await started();
  expect(
    await reported(kernel, "fixture", (state) => state?.error?.endsWith("fixture: reject-initialize") === true, 0),
  ).toEqual({ state: "failed", error: `${error}\nfixture: reject-initialize` });
});

// spec: DMN-1650, DMN-1093
test("keeps the legacy rejection when pi tries a fresh stateless process, but not on reconnect", async () => {
  writeMcpConfig(sandbox.root, { fixture: planned(["reject-initialize", "reject-discovery", "ok"]) });
  const { kernel } = await started();

  expect(
    await reported(kernel, "fixture", (state) => state?.error?.endsWith("fixture: reject-discovery") === true, 0),
  ).toEqual({ state: "failed", error: "unsupported client capabilities\nfixture: reject-discovery" });
  expect(await kernel.call(McpThreadMethods.reconnect, { name: "fixture" })).toEqual({
    fixture: { state: "connected", tools: 2 },
  });
});

// spec: DMN-1650
test("a server the session started is connecting until it answers, never configured", async () => {
  writeMcpConfig(sandbox.root, {
    silent: { ...FIXTURE, env: { FIXTURE_MODE: "silent" } },
    off: { command: "true", enabled: false },
  });
  const { kernel } = await started();

  expect(await kernel.call(McpThreadMethods.servers, {})).toEqual({ silent: { state: "connecting" } });
});

// spec: DMN-1650, DMN-1651
test.each([
  ["auto", "drop"],
  ["auto", "drop-after-fallback"],
  ["2026-07-28", "drop"],
] as const)("reconnects a server after its %s connection closes (%s)", async (protocol, mode) => {
  writeMcpConfig(sandbox.root, { fixture: { ...planned([mode, "ok"]), protocol } });
  const { kernel } = await started();

  expect(await reported(kernel, "fixture", (state) => state?.state === "failed")).toEqual({
    state: "failed",
    tools: 2,
    error: "the connection closed",
  });
  expect(timer.delays()).toEqual([1_000]);
  timer.fireNext();
  expect(
    await reported(kernel, "fixture", (state) => state?.state === "connected" && state.tools !== undefined, 0),
  ).toEqual({
    state: "connected",
    tools: 2,
  });
});

/** A server that runs the modes of `plan` (`fixture-server.ts`), one per start. */
function planned(plan: string[]): Record<string, unknown> {
  return { ...FIXTURE, env: { FIXTURE_PLAN: plan.join(","), PLAN_FILE: join(sandbox.root, "starts") } };
}

/** Waits until the session reports `name` as `check` wants it, with `pending` reconnect waits scheduled (any count when undefined). */
async function reported(
  kernel: Endpoint,
  name: string,
  check: (state: ThreadServerState | undefined) => boolean,
  pending: number | undefined = 1,
): Promise<ThreadServerState> {
  let last: ThreadMcpState = {};
  const settled = async () => {
    for (;;) {
      last = (await kernel.call(McpThreadMethods.servers, {})) as ThreadMcpState;
      const state = last[name];
      if (state !== undefined && check(state) && (pending === undefined || timer.pending.length === pending))
        return state;
      await Bun.sleep(10);
    }
  };
  return within(`${name} to be reported`, settled(), () => JSON.stringify({ last, delays: timer.delays() }));
}

// spec: DMN-1651, DMN-1421, DMN-1422, DMN-1424
test("a dropped server is reconnected with growing waits, reported as it goes, and its tools work again", async () => {
  writeMcpConfig(sandbox.root, { fixture: { ...planned(["drop", "silent", "crash", "drop", "ok"]), timeout: 1 } });
  const { session, kernel, transcript } = await started();

  expect(await reported(kernel, "fixture", (s) => s?.state === "failed")).toMatchObject({
    error: "the connection closed",
  });
  expect(timer.delays()).toEqual([1_000]);

  // The second start never answers: connecting until its request times out.
  timer.fireNext();
  expect(await reported(kernel, "fixture", (s) => s?.state === "connecting", 0)).toEqual({ state: "connecting" });
  expect((await reported(kernel, "fixture", (s) => s?.state === "failed")).error).toBeString();
  expect(timer.delays()).toEqual([2_000]);

  timer.fireNext();
  expect((await reported(kernel, "fixture", (s) => s?.error?.includes("BOOM_TOKEN") === true)).state).toBe("failed");
  expect(timer.delays()).toEqual([4_000]);

  // The fourth start connects, then drops again: the wait starts over.
  timer.fireNext();
  expect(await reported(kernel, "fixture", (s) => s?.error === "the connection closed")).toMatchObject({
    state: "failed",
    tools: 2,
  });
  expect(timer.delays()).toEqual([1_000]);

  timer.fireNext();
  expect(await reported(kernel, "fixture", (s) => s?.tools !== undefined && s.state === "connected", 0)).toEqual({
    state: "connected",
    tools: 2,
  });

  await session.prompt("Echo hi");
  expect(transcript()).toContain("toolResult: echo: hi");
  expect(timer.delays()).toEqual([]);
});

// spec: DMN-1421
test("the wait between failed reconnects doubles up to 30 s", async () => {
  writeMcpConfig(sandbox.root, { fixture: planned(["drop", "crash"]) });
  const { kernel } = await started();

  await reported(kernel, "fixture", (s) => s?.error === "the connection closed");
  const delays = [...timer.delays()];
  for (let attempt = 0; attempt < 6; attempt++) {
    timer.fireNext();
    await reported(kernel, "fixture", (s) => s?.error?.includes("BOOM_TOKEN") === true);
    delays.push(...timer.delays());
  }
  expect(delays).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000]);
});

// spec: DMN-1423
test("a server that never connected is not retried, and reconnects stop when the session shuts down", async () => {
  writeMcpConfig(sandbox.root, {
    fixture: planned(["drop", "crash"]),
    crash: { ...FIXTURE, env: { FIXTURE_MODE: "crash" } },
  });
  const { session, kernel } = await started();

  await reported(kernel, "crash", (s) => s?.state === "failed", undefined);
  await reported(kernel, "fixture", (s) => s?.error === "the connection closed");
  expect(timer.delays()).toEqual([1_000]);

  await session.reload();
  expect(timer.delays()).toEqual([]);
});
