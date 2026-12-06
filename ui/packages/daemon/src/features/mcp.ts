/**
 * MCP (PRT-430..PRT-435): the servers a workspace's threads load (`mcp/servers.ts`: pi's config discovery, the
 * workspace's `mcp.json` / `.mcp.json` and its init files' `ctx.mcp.define`), what a thread's session made of them,
 * and the daemon's own MCP client for widgets.
 *
 * - `workspaces.mcp_servers` lists the configured servers without any thread; `thread.mcp_servers` adds what the
 *   thread's running session saw (connected with its tool count, or failed with the error), never starting it;
 *   `thread.mcp_reconnect` reconnects one server or each in the thread's session (started first when stopped).
 * - `mcp.declared` gives a thread's host the servers its workspace's init files declare (agents only).
 * - `mcp.test` starts each enabled server (or the named one) afresh, lists its tools and stops it (`mcp/probe.ts`).
 * - `mcp.tools` / `mcp.call` reach a server from the daemon with pi's own connection (stdio or Streamable HTTP, OAuth
 *   credentials from `<data>/pi-agent/mcp-auth.json`), one per workspace and server, opened on first use and opened
 *   again when its config entry changes.
 * - A running thread whose servers changed since it started is restarted once it is idle (`threads/reload.ts`).
 */

import { join } from "node:path";
import type { McpCallResult, McpServer, McpServers, McpTool, McpTools } from "@omfp/protocol";
import type { KernelContext } from "../kernel/context.ts";
import { Params, ProtocolError } from "../kernel/errors.ts";
import { LONG_CALL_DEADLINE_MS } from "../kernel/threads.ts";
import type { WorkspaceRuntime } from "../kernel/workspaces.ts";
import { RpcFailure } from "../rpc.ts";
import { loadPiMcp, type McpCredentialStore, type McpServerConnection } from "./mcp/pi-mcp.ts";
import { probeServer } from "./mcp/probe.ts";
import {
  type DeclaredMcpServer,
  isEnabled,
  McpThreadMethods,
  mcpServers,
  type ThreadMcpState,
  workspaceMcpConfig,
} from "./mcp/servers.ts";
import { installReload } from "./threads/reload.ts";

/** One open connection of the daemon's client. */
interface Open {
  /** The entry it was opened with, as JSON: a changed entry opens a new connection. */
  config: string;
  connection: McpServerConnection;
}

export function install(k: KernelContext): void {
  const agentDir = join(k.paths.dataDir, "pi-agent");
  const open = new Map<string, Open>();
  let credentials: McpCredentialStore | undefined;
  let log: object | undefined;

  /** The daemon's MCP OAuth credentials and server log, shared by its connections. */
  const shared = (mcp: Awaited<ReturnType<typeof loadPiMcp>>) => {
    credentials ??= mcp.credentialStore(agentDir);
    log ??= new mcp.McpServerLog(join(agentDir, "mcp.log"));
    return { credentials, log };
  };

  const configOf = async (workspace: WorkspaceRuntime) =>
    workspaceMcpConfig(await loadPiMcp(), agentDir, workspace.path, workspace.registry.mcp);

  k.methods.define("workspaces.mcp_servers", async (raw): Promise<McpServers> => {
    const workspace = k.workspaces.require(new Params("workspaces.mcp_servers", raw).string("workspaceId"));
    return mcpServers(workspace.id, workspace.path, await configOf(workspace), undefined);
  });

  k.methods.define("mcp.declared", (_raw, call): { servers: DeclaredMcpServer[] } => {
    if (call.principal.kind !== "agent") {
      throw new RpcFailure("unauthorized", "`mcp.declared` answers a thread's agent only");
    }
    return { servers: k.threads.require(call.principal.threadId).workspace.registry.mcp };
  });

  k.methods.define("thread.mcp_servers", async (raw): Promise<McpServers> => {
    const thread = k.threads.require(new Params("thread.mcp_servers", raw).string("threadId"));
    const running = thread.hostState === "running";
    const states = running ? ((await thread.call(McpThreadMethods.servers, {})) as ThreadMcpState) : {};
    const { workspace } = thread;
    return mcpServers(workspace.id, workspace.path, await configOf(workspace), {
      threadId: thread.id,
      running,
      states,
    });
  });

  k.methods.define("thread.mcp_reconnect", async (raw): Promise<McpServers> => {
    const params = new Params("thread.mcp_reconnect", raw);
    const thread = k.threads.require(params.string("threadId"));
    const name = params.optionalString("name");
    const states = (await thread.call(
      McpThreadMethods.reconnect,
      name === undefined ? {} : { name },
      LONG_CALL_DEADLINE_MS,
    )) as ThreadMcpState;
    const { workspace } = thread;
    return mcpServers(workspace.id, workspace.path, await configOf(workspace), {
      threadId: thread.id,
      running: true,
      states,
    });
  });

  k.methods.define("mcp.test", async (raw): Promise<McpServers> => {
    const params = new Params("mcp.test", raw);
    const workspace = k.workspaces.require(params.string("workspaceId"));
    const name = params.optionalString("name");
    const timeoutSeconds = params.optionalNumber("timeoutSeconds");
    if (timeoutSeconds !== undefined && !(timeoutSeconds >= 1 && timeoutSeconds <= MAX_TEST_SECONDS)) {
      throw new RpcFailure("bad_request", `mcp.test: \`timeoutSeconds\` must be 1..${MAX_TEST_SECONDS}`);
    }
    const mcp = await loadPiMcp();
    const config = await configOf(workspace);
    if (name !== undefined) {
      const entry = config.servers.find((found) => found.name === name);
      if (entry === undefined) {
        throw new RpcFailure("not_found", `no MCP server \`${name}\` in workspace ${workspace.id}'s config`);
      }
      if (!isEnabled(entry)) throw new RpcFailure("bad_request", `mcp.test: MCP server \`${name}\` is disabled`);
    }
    const tested = config.servers.filter((entry) => isEnabled(entry) && (name === undefined || entry.name === name));
    const results = new Map(
      await Promise.all(
        tested.map(
          async (entry) =>
            [
              entry.name,
              await probeServer(mcp, {
                entry,
                cwd: workspace.path,
                ...shared(mcp),
                timeoutMs: (timeoutSeconds ?? entry.config.timeout ?? DEFAULT_TEST_SECONDS) * 1000,
              }),
            ] as const,
        ),
      ),
    );
    const listing = mcpServers(workspace.id, workspace.path, config, undefined);
    return {
      ...listing,
      servers: listing.servers.map((server): McpServer => {
        const result = results.get(server.name);
        if (result === undefined) return server;
        return result.state === "connected"
          ? { ...server, state: "connected", tested: true, tools: result.toolNames.length, toolNames: result.toolNames }
          : { ...server, state: "failed", tested: true, error: result.error };
      }),
    };
  });

  /** The connection to `server` of the workspace, opened when needed. */
  const connection = async (method: string, workspaceId: string, server: string): Promise<McpServerConnection> => {
    const workspace = k.workspaces.require(workspaceId);
    const mcp = await loadPiMcp();
    const entry = (await configOf(workspace)).servers.find((found) => found.name === server);
    if (entry === undefined) {
      throw new RpcFailure("not_found", `no MCP server \`${server}\` in workspace ${workspaceId}'s config`);
    }
    if (!isEnabled(entry)) throw new RpcFailure("bad_request", `${method}: MCP server \`${server}\` is disabled`);
    const key = `${workspace.id}\0${server}`;
    const config = JSON.stringify(entry);
    const kept = open.get(key);
    if (kept?.config === config) return kept.connection;
    void kept?.connection.close();
    const created = new mcp.McpServerConnection({
      entry,
      cwd: workspace.path,
      createTransport: mcp.createDefaultTransport,
      ...shared(mcp),
      onTools: () => {},
    });
    open.set(key, { config, connection: created });
    return created;
  };

  k.methods.define("mcp.tools", async (raw): Promise<McpTools> => {
    const params = new Params("mcp.tools", raw);
    const workspaceId = params.string("workspaceId");
    const server = params.string("server");
    const opened = await connection("mcp.tools", workspaceId, server);
    try {
      const tools = await (await opened.getClient()).listTools({ timeoutMs: opened.timeoutMs });
      return {
        workspaceId,
        server,
        tools: tools
          .filter((tool) => typeof tool.name === "string" && tool.name !== "")
          .map(
            (tool): McpTool => ({
              name: tool.name,
              ...(tool.title === undefined ? {} : { title: tool.title }),
              ...(tool.description === undefined ? {} : { description: tool.description }),
              inputSchema: tool.inputSchema ?? { type: "object" },
              ...(tool.outputSchema === undefined ? {} : { outputSchema: tool.outputSchema }),
              ...(tool.annotations === undefined ? {} : { annotations: tool.annotations }),
            }),
          ),
      };
    } catch (error) {
      throw mcpFailure(server, error);
    }
  });

  k.methods.define("mcp.call", async (raw): Promise<McpCallResult> => {
    const params = new Params("mcp.call", raw);
    const server = params.string("server");
    const tool = params.string("tool");
    const args = params.optionalObject("arguments") === undefined ? {} : params.raw("arguments");
    const opened = await connection("mcp.call", params.string("workspaceId"), server);
    try {
      const result = await opened.callTool(tool, args as Record<string, unknown>, { timeoutMs: opened.timeoutMs });
      return {
        content: result.content ?? [],
        isError: result.isError === true,
        ...(result.structuredContent === undefined ? {} : { structuredContent: result.structuredContent }),
      };
    } catch (error) {
      throw mcpFailure(server, error);
    }
  });

  k.onStop(async () => {
    const closing = [...open.values()].map(({ connection: opened }) => opened.close());
    open.clear();
    await Promise.allSettled(closing);
  });
  k.workspaces.onRemoved((workspace) => {
    for (const [key, { connection: opened }] of open) {
      if (!key.startsWith(`${workspace.id}\0`)) continue;
      open.delete(key);
      void opened.close();
    }
  });

  installReload(k, "MCP servers", async (workspace) => {
    const { servers } = await configOf(workspace);
    return JSON.stringify(servers.map(({ name, config }) => [name, config]));
  });
}

/** How long `mcp.test` gives a server whose entry sets no `timeout`, as pi does (seconds). */
const DEFAULT_TEST_SECONDS = 60;
/** The longest `timeoutSeconds` of `mcp.test`. */
const MAX_TEST_SECONDS = 600;

/**
 * The protocol error of a failed MCP request: a JSON-RPC error of the server is `bad_request` with its code in
 * `details.mcpCode`, a refused sign-in `unauthorized`, anything else (transport, timeout) `internal`.
 */
function mcpFailure(server: string, error: unknown): Error {
  if (!(error instanceof Error)) return new RpcFailure("internal", `MCP server \`${server}\`: ${String(error)}`);
  const message = `MCP server \`${server}\`: ${error.message}`;
  if (error.name === "McpError" && "code" in error && typeof error.code === "number") {
    return new ProtocolError({ code: "bad_request", message, details: { mcpCode: error.code } });
  }
  if (error.name === "McpAuthRequiredError" || error.name === "McpOAuthAuthorizationRequiredError") {
    return new ProtocolError({ code: "unauthorized", message, details: { reauth: `/mcp login ${server}` } });
  }
  return new RpcFailure("internal", message);
}
