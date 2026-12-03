// MCP against a real daemon (fake hosts, port 0, a temporary directory): the servers a workspace's threads load, as
// pi discovers them, and the daemon's own MCP client calling the stdio fixture server for widgets.

import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ErrorBody, McpCallResult, McpServers, McpTools } from "@omfp/protocol";
import { RawSocket, removeDir, resultOf, type TestDaemon, testDaemon, within } from "../kernel/support.ts";
import { FIXTURE, writeMcpConfig } from "./support.ts";

let daemon: TestDaemon;
let socket: RawSocket;
let workspaceId: string;
let folder: string;

beforeAll(async () => {
  daemon = await testDaemon();
  socket = await RawSocket.ready(daemon.daemon);
  const listed = resultOf(await socket.request("workspaces.list", {})) as {
    workspaces: { id: string; path: string }[];
  };
  const alpha = listed.workspaces.find((workspace) => workspace.path.endsWith("/alpha"));
  workspaceId = alpha?.id ?? "";
  folder = alpha?.path ?? "";
  writeMcpConfig(folder, {
    fixture: FIXTURE,
    off: { command: "true", enabled: false },
    remote: { url: "https://user:secret@mcp.example.net/mcp?token=1#top" },
    shadowed: { command: "project-wins" },
  });
  // The daemon's pi agent directory holds the config every workspace shares.
  mkdirSync(join(daemon.dataDir, "pi-agent"), { recursive: true });
  writeFileSync(
    join(daemon.dataDir, "pi-agent", "mcp.json"),
    JSON.stringify({ mcpServers: { everywhere: { command: "global-server" }, shadowed: { command: "global-loses" } } }),
  );
  // The formats omfp users already have: the workspace's `mcp.json` and Claude Code's `.mcp.json`.
  writeFileSync(
    join(folder, "mcp.json"),
    JSON.stringify({ mcpServers: { everywhere: { command: "root-wins" }, rooted: { command: "root-server" } } }),
  );
  writeFileSync(
    join(folder, ".mcp.json"),
    JSON.stringify({
      mcpServers: { fixture: { command: "pi-file-wins" }, rooted: { command: "loses" }, claude: { command: "c" } },
    }),
  );
});

afterAll(async () => {
  socket.close();
  await daemon.stop();
  removeDir(daemon);
});

async function call<T>(method: string, params: unknown): Promise<T> {
  return resultOf(await socket.request(method, params)) as T;
}

async function failure(method: string, params: unknown): Promise<ErrorBody> {
  const response = await socket.request(method, params);
  if (response.ok) throw new Error(`${method} succeeded: ${JSON.stringify(response.result)}`);
  return response.error;
}

// spec: PRT-430, PRT-433, DMN-1094
test("a workspace's servers come from .pi/mcp.json, mcp.json, .mcp.json, then the daemon's pi config", async () => {
  const listed = await call<McpServers>("workspaces.mcp_servers", { workspaceId });

  expect(listed).toMatchObject({
    workspaceId,
    threadId: null,
    running: false,
    projectConfig: join(folder, ".pi", "mcp.json"),
  });
  const byName = Object.fromEntries(listed.servers.map((server) => [server.name, server]));
  expect(Object.keys(byName).sort()).toEqual([
    "claude",
    "everywhere",
    "fixture",
    "off",
    "remote",
    "rooted",
    "shadowed",
  ]);
  expect(byName.fixture).toEqual({
    name: "fixture",
    transport: "stdio",
    target: `${FIXTURE.command} ${FIXTURE.args.join(" ")}`,
    source: { path: join(folder, ".pi", "mcp.json"), tool: "pi", workspacePath: ".pi/mcp.json" },
    state: "configured",
    checkable: true,
  });
  expect(byName.off).toMatchObject({ state: "disabled", checkable: false });
  expect(byName.remote).toMatchObject({ transport: "http", target: "https://mcp.example.net/mcp" });
  expect(byName.shadowed?.target).toBe("project-wins");
  expect(byName.everywhere).toMatchObject({
    target: "root-wins",
    source: { path: join(folder, "mcp.json"), tool: "mcp", workspacePath: "mcp.json" },
  });
  expect(byName.rooted?.target).toBe("root-server");
  expect(byName.claude?.source).toEqual({
    path: join(folder, ".mcp.json"),
    tool: "claude",
    workspacePath: ".mcp.json",
  });
});

// spec: PRT-431
test("a thread that does not run lists its servers as configured, without starting", async () => {
  const thread = await call<{ id: string }>("threads.create", { workspace: { id: workspaceId } });
  const listed = await call<McpServers>("thread.mcp_servers", { threadId: thread.id });
  expect(listed).toMatchObject({ threadId: thread.id, running: false });
  expect(listed.servers.find((server) => server.name === "fixture")?.state).toBe("configured");
});

// spec: PRT-434, DMN-1095
test("mcp.tools lists the server's tools in its order", async () => {
  const listed = await call<McpTools>("mcp.tools", { workspaceId, server: "fixture" });
  expect(listed).toEqual({
    workspaceId,
    server: "fixture",
    tools: [
      {
        name: "echo",
        title: "Echo",
        description: "Says the text back.",
        inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
        annotations: { readOnlyHint: true },
      },
      { name: "fail", description: "Always fails.", inputSchema: { type: "object", properties: {} } },
    ],
  });
});

// spec: PRT-435, DMN-1095
test("mcp.call answers the server's result, a tool failure included", async () => {
  expect(
    await call<McpCallResult>("mcp.call", { workspaceId, server: "fixture", tool: "echo", arguments: { text: "hi" } }),
  ).toEqual({ content: [{ type: "text", text: "echo: hi" }], structuredContent: { text: "echo: hi" }, isError: false });
  expect(await call<McpCallResult>("mcp.call", { workspaceId, server: "fixture", tool: "fail" })).toEqual({
    content: [{ type: "text", text: "it failed" }],
    isError: true,
  });
});

// spec: DMN-1090
test("errors of the daemon's MCP calls", async () => {
  const unknownTool = await failure("mcp.call", { workspaceId, server: "fixture", tool: "nope" });
  expect(unknownTool).toMatchObject({ code: "bad_request", details: { mcpCode: -32602 } });
  expect((await failure("mcp.tools", { workspaceId, server: "missing" })).code).toBe("not_found");
  expect((await failure("mcp.tools", { workspaceId, server: "off" })).code).toBe("bad_request");
  expect((await failure("mcp.tools", { workspaceId: "nope", server: "fixture" })).code).toBe("not_found");
  expect((await failure("mcp.tools", { workspaceId, server: "everywhere" })).code).toBe("internal");
});

// spec: DMN-1095
test("removing a workspace closes the daemon's connections to its servers", async () => {
  const listed = resultOf(await socket.request("workspaces.list", {})) as {
    workspaces: { id: string; path: string }[];
  };
  const beta = listed.workspaces.find((workspace) => workspace.path.endsWith("/beta"));
  const pidFile = join(daemon.dir, "beta-server.pid");
  writeMcpConfig(beta?.path ?? "", { served: { ...FIXTURE, env: { PID_FILE: pidFile } } });
  await call<McpTools>("mcp.tools", { workspaceId: beta?.id, server: "served" });
  const pid = Number(readFileSync(pidFile, "utf8"));
  const running = () => {
    try {
      process.kill(pid, 0);
      return existsSync(`/proc/${pid}`) && !/^\d+ \(.*\) Z/.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
    } catch {
      return false;
    }
  };
  expect(running()).toBe(true);

  await call("workspaces.remove", { workspaceId: beta?.id });

  await within(
    "the server to exit",
    (async () => {
      while (running()) await Bun.sleep(10);
    })(),
  );
});
