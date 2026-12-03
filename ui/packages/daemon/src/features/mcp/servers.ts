/**
 * The MCP servers of a workspace, the first source defining a name winning: the workspace's `.pi/mcp.json` (pi's own
 * project file; workspaces are trusted projects), its `mcp.json`, its `.mcp.json` (Claude Code's), the servers its
 * init files declare (`ctx.mcp.define`), then the daemon's pi agent directory's `mcp.json` (`<data>/pi-agent/mcp.json`,
 * every workspace's). All files use the `mcpServers` shape. Also the protocol's view of them (`McpServers`) and the
 * names of the thread host's MCP methods.
 */

import { readFileSync } from "node:fs";
import { basename, isAbsolute, join, relative, sep } from "node:path";
import type { LoadedMcpConfig, McpServerEntry } from "@earendil-works/pi-coding-agent";
import type { McpServer, McpServers, McpState } from "@omfp/protocol";
import type { Registry } from "../../contracts.ts";
import type { PiMcp } from "./pi-mcp.ts";

/** A server an init file declared. */
export type DeclaredMcpServer = Registry["mcp"][number];

/** Kernel→thread host methods of the MCP thread feature. */
export const McpThreadMethods = {
  /** `{}` → `ThreadMcpState`: the session's servers as it connected them. */
  servers: "mcp.servers",
  /** `{ name? }` → `ThreadMcpState`: reconnects one enabled server, or each, in the running session. */
  reconnect: "mcp.reconnect",
} as const;

/** What a thread's session knows of one server it connects. */
export interface ThreadServerState {
  state: McpState;
  tools?: number;
  error?: string;
}

/** A thread host's answer: per server name, the state its session last saw. */
export type ThreadMcpState = Record<string, ThreadServerState>;

/** The servers of the workspace in `folder` declaring `declared`, with the daemon's agent directory `agentDir`. */
export function workspaceMcpConfig(
  mcp: PiMcp,
  agentDir: string,
  folder: string,
  declared: readonly DeclaredMcpServer[],
): LoadedMcpConfig {
  const loaded = mcp.loadMcpConfig({ agentDir, cwd: folder, projectTrusted: true });
  const errors = [...loaded.errors];
  const taken = new Set(loaded.servers.filter((entry) => entry.scope === "project").map((entry) => entry.name));
  /** The workspace's other servers, by precedence. */
  const more: McpServerEntry[] = [];
  const add = (name: string, raw: unknown, source: string) => {
    if (taken.has(name)) return;
    const config = mcp.validateMcpServerConfig(name, raw);
    if (typeof config === "string") {
      errors.push(`${source}: ${config}`);
      return;
    }
    taken.add(name);
    more.push({ name, config, source, scope: "project" });
  };
  for (const file of [join(folder, "mcp.json"), join(folder, ".mcp.json")]) {
    for (const [name, raw] of Object.entries(readServers(file, errors))) add(name, raw, file);
  }
  for (const server of declared) add(server.name, server.config, server.origin);
  // They replace the daemon-wide servers of the same name in place, and follow pi's otherwise.
  const servers = loaded.servers.map(
    (entry) => (entry.scope === "project" ? undefined : more.find(({ name }) => name === entry.name)) ?? entry,
  );
  for (const entry of more) if (!servers.includes(entry)) servers.push(entry);
  return { ...loaded, servers, errors };
}

/** The `mcpServers` of a config file; none when it is missing, an error when it is no such JSON. */
function readServers(file: string, errors: string[]): Record<string, unknown> {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === "object" && parsed !== null && "mcpServers" in parsed) {
      const { mcpServers } = parsed;
      if (typeof mcpServers === "object" && mcpServers !== null && !Array.isArray(mcpServers)) {
        return mcpServers as Record<string, unknown>;
      }
    }
    errors.push(`${file}: no \`mcpServers\` object`);
  } catch (error) {
    errors.push(`${file}: ${error instanceof Error ? error.message : String(error)}`);
  }
  return {};
}

/**
 * The tool whose config `source` is: `claude` (`.mcp.json`), `mcp` (the workspace's `mcp.json`), `pi` (pi's files),
 * `omfp` (an init file's declaration).
 */
function toolOf(source: string, folder: string): string {
  if (basename(source) === ".mcp.json") return "claude";
  if (source === join(folder, "mcp.json")) return "mcp";
  return source.endsWith(".json") ? "pi" : "omfp";
}

/** The workspace's own MCP config file, `<workspace>/.pi/mcp.json`. */
export function projectConfig(folder: string): string {
  return join(folder, ".pi", "mcp.json");
}

/** Whether pi connects to the entry. */
export function isEnabled(entry: McpServerEntry): boolean {
  return entry.config.enabled !== false;
}

/** The command of a stdio server with its arguments, or the URL of a remote one without query, fragment or user info. */
function target(entry: McpServerEntry): string {
  const { config } = entry;
  if (!("url" in config)) return [config.command, ...(config.args ?? [])].join(" ");
  try {
    const url = new URL(config.url);
    url.search = "";
    url.hash = "";
    url.username = "";
    url.password = "";
    return url.href;
  } catch {
    return config.url;
  }
}

/** The protocol's view of the servers of `config` in `folder`, with the states a thread's session saw. */
export function mcpServers(
  workspaceId: string,
  folder: string,
  config: LoadedMcpConfig,
  thread: { threadId: string; running: boolean; states: ThreadMcpState } | undefined,
): McpServers {
  const servers = config.servers.map((entry): McpServer => {
    const inside = relative(folder, entry.source);
    const seen = thread?.states[entry.name];
    const enabled = isEnabled(entry);
    return {
      name: entry.name,
      transport: "url" in entry.config ? "http" : "stdio",
      target: target(entry),
      source: {
        path: entry.source,
        tool: toolOf(entry.source, folder),
        ...(!isAbsolute(entry.source) || inside.startsWith("..") || inside.startsWith(sep)
          ? {}
          : { workspacePath: inside }),
      },
      state: !enabled ? "disabled" : (seen?.state ?? "configured"),
      checkable: enabled,
      ...(enabled && seen?.tools !== undefined ? { tools: seen.tools } : {}),
      ...(enabled && seen?.error !== undefined ? { error: seen.error } : {}),
    };
  });
  return {
    workspaceId,
    threadId: thread?.threadId ?? null,
    running: thread?.running ?? false,
    projectConfig: projectConfig(folder),
    servers,
  };
}
