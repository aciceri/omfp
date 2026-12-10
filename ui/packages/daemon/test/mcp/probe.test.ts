// `mcp.test` against a real daemon (fake hosts, port 0, a temporary directory): the daemon starts each server of the
// workspace with its config, stdio and Streamable HTTP alike (a loopback server), and reports what it answered.

import { afterAll, beforeAll, expect, test } from "bun:test";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { ErrorBody, McpServer, McpServers } from "@omfp/protocol";
import { type ProcessIdentity, processesStillLive } from "../fixtures/process-identity.ts";
import { RawSocket, removeDir, resultOf, type TestDaemon, testDaemon } from "../kernel/support.ts";
import { FIXTURE, writeMcpConfig } from "./support.ts";

interface RpcRequest {
  id?: unknown;
  method?: string;
  params?: { protocolVersion?: string };
}

/** A legacy or stateless HTTP MCP server on loopback, with one tool, behind a static bearer token. */
function httpServer(): ReturnType<typeof Bun.serve> {
  return Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      if (request.headers.get("authorization") !== "Bearer static") return new Response("no", { status: 403 });
      if (request.method !== "POST") return new Response(null, { status: 405 });
      const message = (await request.json()) as RpcRequest;
      if (message.id === undefined) return new Response(null, { status: 202 });
      const stateless = new URL(request.url).pathname === "/stateless";
      let result: unknown;
      if (message.method === "initialize" && !stateless) {
        result = {
          protocolVersion: message.params?.protocolVersion ?? "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "remote", version: "1.0.0" },
        };
      } else if (message.method === "server/discover" && stateless) {
        result = { supportedVersions: ["2026-07-28"], capabilities: { tools: {} } };
      } else if (message.method === "tools/list") {
        result = { tools: [{ name: "whoami", inputSchema: { type: "object", properties: {} } }] };
      }
      return Response.json(
        result === undefined
          ? { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "unknown method" } }
          : { jsonrpc: "2.0", id: message.id, result },
      );
    },
  });
}

let daemon: TestDaemon;
let socket: RawSocket;
let server: ReturnType<typeof Bun.serve>;
let workspaceId: string;
let identityFile: string;

beforeAll(async () => {
  server = httpServer();
  daemon = await testDaemon();
  socket = await RawSocket.ready(daemon.daemon);
  const listed = resultOf(await socket.request("workspaces.list", {})) as {
    workspaces: { id: string; path: string }[];
  };
  const alpha = listed.workspaces.find((workspace) => workspace.path.endsWith("/alpha"));
  workspaceId = alpha?.id ?? "";
  identityFile = join(daemon.dir, "probed-process.json");
  writeMcpConfig(alpha?.path ?? "", {
    fixture: process.platform === "linux" ? { ...FIXTURE, env: { PROCESS_IDENTITY_FILE: identityFile } } : FIXTURE,
    crash: { ...FIXTURE, env: { FIXTURE_MODE: "crash" } },
    silent: { ...FIXTURE, env: { FIXTURE_MODE: "silent" } },
    missing: { command: join(daemon.dir, "no-such-program") },
    remote: { url: `http://127.0.0.1:${server.port}/mcp`, headers: { Authorization: "Bearer static" } },
    stateless: {
      url: `http://127.0.0.1:${server.port}/stateless`,
      headers: { Authorization: "Bearer static" },
      protocol: "2026-07-28",
    },
    off: { command: "true", enabled: false },
  });
});

afterAll(async () => {
  socket.close();
  await daemon.stop();
  removeDir(daemon);
  await server.stop(true);
});

async function call<T>(method: string, params: unknown): Promise<T> {
  return resultOf(await socket.request(method, params)) as T;
}

async function failure(method: string, params: unknown): Promise<ErrorBody> {
  const response = await socket.request(method, params);
  if (response.ok) throw new Error(`${method} succeeded: ${JSON.stringify(response.result)}`);
  return response.error;
}

function byName(listing: McpServers): Record<string, McpServer> {
  return Object.fromEntries(listing.servers.map((found) => [found.name, found]));
}

// spec: PRT-500, DMN-1652
test("mcp.test starts every enabled server and reports its tools, or why it failed", async () => {
  const tested = await call<McpServers>("mcp.test", { workspaceId, timeoutSeconds: 2 });

  expect(tested).toMatchObject({ workspaceId, threadId: null, running: false });
  const servers = byName(tested);
  expect(servers.fixture).toMatchObject({
    state: "connected",
    tested: true,
    tools: 2,
    toolNames: ["echo", "fail"],
    checkable: true,
  });
  expect(servers.fixture?.error).toBeUndefined();
  expect(servers.remote).toMatchObject({ state: "connected", tested: true, tools: 1, toolNames: ["whoami"] });
  expect(servers.stateless).toMatchObject({ state: "connected", tested: true, tools: 1, toolNames: ["whoami"] });
  // A stdio server's error ends with what it wrote to stderr.
  expect(servers.crash).toMatchObject({ state: "failed", tested: true });
  expect(servers.crash?.error).toContain("fixture: BOOM_TOKEN is not set");
  expect(servers.missing).toMatchObject({ state: "failed", tested: true });
  expect(servers.missing?.error).toBeString();
  // A server that never answers fails once the timeout passed.
  expect(servers.silent).toMatchObject({ state: "failed", tested: true });
  expect(servers.silent?.error).toContain("2 s");
  // A disabled server is not started.
  expect(servers.off).toMatchObject({ state: "disabled", checkable: false });
  expect(servers.off?.tested).toBeUndefined();
}, 20_000);

// spec: DMN-1652
// spec-platform: linux
test.skipIf(process.platform !== "linux")("a tested server's process is stopped once the test answered", async () => {
  rmSync(identityFile, { force: true });
  const tested = await call<McpServers>("mcp.test", { workspaceId, name: "fixture" });
  expect(byName(tested).fixture).toMatchObject({ state: "connected", tested: true });
  // The probe can stop the server before returning, so the fixture captures its identity at startup.
  const server = JSON.parse(readFileSync(identityFile, "utf8")) as ProcessIdentity;
  expect(await processesStillLive([server])).toEqual([]);
});

// spec: PRT-500
test("mcp.test with a name tests that server only", async () => {
  const servers = byName(await call<McpServers>("mcp.test", { workspaceId, name: "remote" }));
  expect(servers.remote).toMatchObject({ state: "connected", tested: true, tools: 1 });
  expect(servers.fixture).toMatchObject({ state: "configured" });
  expect(servers.fixture?.tested).toBeUndefined();
});

// spec: PRT-500
test("mcp.test refuses an unknown or disabled server and a bad timeout", async () => {
  expect((await failure("mcp.test", { workspaceId, name: "nope" })).code).toBe("not_found");
  expect((await failure("mcp.test", { workspaceId, name: "off" })).code).toBe("bad_request");
  expect((await failure("mcp.test", { workspaceId, timeoutSeconds: 0 })).code).toBe("bad_request");
  expect((await failure("mcp.test", { workspaceId: "nope" })).code).toBe("not_found");
});
