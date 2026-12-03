// MCP servers declared in a workspace's `init.ts` (`ctx.mcp.define`), with the real workspace host: listed with the
// workspace's servers, reached by `mcp.call`, below a config file's server of the same name; a window cannot read
// the declared entries meant for threads.

import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpCallResult, McpServers } from "@omfp/protocol";
import { RawSocket, removeDir, resultOf, type TestDaemon, testDaemon, within } from "../kernel/support.ts";
import { FIXTURE } from "./support.ts";

const INIT = `export default function apply(ctx) {
  ctx.mcp.define("declared", ${JSON.stringify({ ...FIXTURE, cwd: "./sub" })});
  ctx.mcp.define("filed", { command: "declared-loses" });
}
`;

let folder: string;
let daemon: TestDaemon;
let socket: RawSocket;
let workspaceId: string;

beforeAll(async () => {
  folder = realpathSync(mkdtempSync(join(tmpdir(), "omfp-mcp-declared-")));
  mkdirSync(join(folder, ".omfp"));
  mkdirSync(join(folder, ".omfp", "sub"));
  writeFileSync(join(folder, ".omfp", "init.ts"), INIT);
  writeFileSync(join(folder, ".mcp.json"), JSON.stringify({ mcpServers: { filed: { command: "file-wins" } } }));
  daemon = await testDaemon({
    workspaces: [folder],
    workspaceHost: new URL("../../src/hosts/workspace.ts", import.meta.url),
  });
  socket = await RawSocket.ready(daemon.daemon);
  const listed = resultOf(await socket.request("workspaces.list", {})) as {
    workspaces: { id: string; path: string }[];
  };
  workspaceId = listed.workspaces.find((workspace) => workspace.path === folder)?.id ?? "";
}, 20_000);

afterAll(async () => {
  socket.close();
  await daemon.stop();
  removeDir(daemon);
  rmSync(folder, { recursive: true, force: true });
});

/** The workspace's servers once its init file's declarations reached the kernel. */
async function declaredServers(): Promise<McpServers> {
  const listed = async () => {
    for (;;) {
      const servers = resultOf(await socket.request("workspaces.mcp_servers", { workspaceId })) as McpServers;
      if (servers.servers.some((server) => server.name === "declared")) return servers;
    }
  };
  return await within("the init file's MCP servers", listed());
}

// spec: DMN-1096, PRT-433
test("an init file's servers are listed after the config files' and reached by mcp.call", async () => {
  const listed = await declaredServers();
  const declared = listed.servers.find((server) => server.name === "declared");
  expect(declared).toMatchObject({
    transport: "stdio",
    state: "configured",
    source: { path: join(folder, ".omfp", "init.ts"), tool: "omfp", workspacePath: ".omfp/init.ts" },
  });
  expect(listed.servers.find((server) => server.name === "filed")?.target).toBe("file-wins");

  const result = resultOf(
    await socket.request("mcp.call", { workspaceId, server: "declared", tool: "echo", arguments: { text: "init" } }),
  ) as McpCallResult;
  expect(result.content).toEqual([{ type: "text", text: "echo: init" }]);
});

// spec: DMN-1096
test("a window cannot read the declared entries", async () => {
  const response = await socket.request("mcp.declared", {});
  expect(response.ok ? undefined : response.error.code).toBe("unauthorized");
});
