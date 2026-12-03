/** Helpers of the MCP tests: the stdio fixture server and a workspace's `.pi/mcp.json`. */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** The config entry of the stdio fixture server (`fixture-server.ts`). */
export const FIXTURE = {
  command: process.execPath,
  args: [fileURLToPath(new URL("./fixture-server.ts", import.meta.url))],
};

/** Writes `<folder>/.pi/mcp.json` with `servers` as its `mcpServers`; returns its path. */
export function writeMcpConfig(folder: string, servers: Record<string, unknown>): string {
  mkdirSync(join(folder, ".pi"), { recursive: true });
  const path = join(folder, ".pi", "mcp.json");
  writeFileSync(path, JSON.stringify({ mcpServers: servers }));
  return path;
}
