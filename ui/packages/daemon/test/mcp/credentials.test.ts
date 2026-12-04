// One store of MCP OAuth credentials through the whole daemon with its real hosts: a thread's session (in its worker)
// and the daemon's own MCP client both reach a Streamable HTTP server that wants a bearer token, with the token kept
// in `<data>/pi-agent/mcp-auth.json` only.

import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpServers, McpTools } from "@omfp/protocol";
import { RawSocket, removeDir, resultOf, type TestDaemon, testDaemon, within } from "../kernel/support.ts";
import { writeMcpConfig } from "./support.ts";

const TOKEN = "the-signed-in-token";

interface RpcRequest {
  id?: unknown;
  method?: string;
  params?: { protocolVersion?: string };
}

/** A Streamable HTTP MCP server answering in JSON, only to requests with `Authorization: Bearer <TOKEN>`. */
function bearerServer(): ReturnType<typeof Bun.serve> {
  return Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      if (request.headers.get("authorization") !== `Bearer ${TOKEN}`) {
        return new Response("sign in first", { status: 401, headers: { "www-authenticate": "Bearer" } });
      }
      if (request.method !== "POST") return new Response(null, { status: 405 });
      const message = (await request.json()) as RpcRequest;
      if (message.id === undefined) return new Response(null, { status: 202 });
      const result =
        message.method === "initialize"
          ? {
              protocolVersion: message.params?.protocolVersion ?? "2025-06-18",
              capabilities: { tools: {} },
              serverInfo: { name: "bearer", version: "1.0.0" },
            }
          : message.method === "tools/list"
            ? { tools: [{ name: "whoami", inputSchema: { type: "object", properties: {} } }] }
            : undefined;
      const body =
        result === undefined
          ? { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "unknown method" } }
          : { jsonrpc: "2.0", id: message.id, result };
      return Response.json(body);
    },
  });
}

let folder: string;
let server: ReturnType<typeof Bun.serve>;
let daemon: TestDaemon;
let socket: RawSocket;
let workspaceId: string;

beforeAll(async () => {
  server = bearerServer();
  const url = `http://127.0.0.1:${server.port}/mcp`;
  folder = realpathSync(mkdtempSync(join(tmpdir(), "omfp-mcp-auth-")));
  writeMcpConfig(folder, { remote: { url } });
  daemon = await testDaemon({
    workspaces: [folder],
    threadHost: new URL("../../src/hosts/thread.ts", import.meta.url),
    workspaceHost: new URL("../../src/hosts/workspace.ts", import.meta.url),
    model: { faux: new URL("./faux-mcp.ts", import.meta.url).pathname },
    // A pi session's first start in a worker loads pi: more than the fake hosts' deadline.
    timing: { deadlineMs: 15_000, heartbeatMs: 1_000, maxRestarts: 1, restartWindowMs: 60_000 },
  });
  // The sign-in as pi stores it (key `mcp__<server>|<url>`), in the daemon's agent directory only.
  const agentDir = join(daemon.dataDir, "pi-agent");
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(
    join(agentDir, "mcp-auth.json"),
    JSON.stringify({
      [`mcp__remote|${url}`]: { serverUrl: url, tokens: { access_token: TOKEN, token_type: "Bearer" } },
    }),
  );
  socket = await RawSocket.ready(daemon.daemon);
  const listed = resultOf(await socket.request("workspaces.list", {})) as {
    workspaces: { id: string; path: string }[];
  };
  workspaceId = listed.workspaces.find((found) => found.path === folder)?.id ?? "";
}, 30_000);

afterAll(async () => {
  socket.close();
  await daemon.stop();
  removeDir(daemon);
  rmSync(folder, { recursive: true, force: true });
  await server.stop(true);
});

// spec: DMN-1275
test("a thread's session and the daemon's MCP client sign in with the same stored credentials", async () => {
  const thread = resultOf(await socket.request("threads.create", { workspace: { id: workspaceId } })) as {
    id: string;
  };
  // Reconnecting starts the thread's host; its session connects the server.
  resultOf(await socket.request("thread.mcp_reconnect", { threadId: thread.id, name: "remote" }));
  const connected = async () => {
    for (;;) {
      const servers = resultOf(await socket.request("thread.mcp_servers", { threadId: thread.id })) as McpServers;
      const remote = servers.servers.find((found) => found.name === "remote");
      if (remote?.state === "connected" && remote.tools === 1) return remote;
      if (remote?.state === "failed") throw new Error(`the thread's session failed: ${remote.error}`);
    }
  };
  expect(await within("the thread's session to connect", connected(), () => "", 20_000)).toMatchObject({
    state: "connected",
    tools: 1,
  });

  const tools = resultOf(await socket.request("mcp.tools", { workspaceId, server: "remote" })) as McpTools;
  expect(tools.tools.map((tool) => tool.name)).toEqual(["whoami"]);
}, 30_000);
