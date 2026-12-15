/**
 * pi's own MCP code that `@earendil-works/pi-coding-agent` (pinned 1.10.0) does not export: its config loader
 * (`loadMcpConfig`: `<agentDir>/mcp.json`, then `<project>/.pi/mcp.json` when the project is trusted), its default
 * transports (stdio and Streamable HTTP, with `${VAR}` and `!command` values resolved), its server connection (connect,
 * reconnect, OAuth refresh, tool calls) and its OAuth credential store. They are imported by file URL next to the
 * package's entry, so the daemon's MCP client and the threads' MCP extension share one implementation and one
 * `mcp-auth.json`. The types are the subset the daemon uses.
 *
 * Loaded on demand (`loadPiMcp`), never at import: a module with a top-level `await` would delay the evaluation of a
 * host's entry, so the worker would miss its `init` message.
 */

import type {
  LoadedMcpConfig,
  McpExtensionOptions,
  McpServerEntry,
  McpTransportFactory,
} from "@earendil-works/pi-coding-agent";

/** pi-mcp's transport, as pi's transport factory returns it. */
export type McpTransport = ReturnType<McpTransportFactory>;

/** One tool of an MCP server, as its `tools/list` describes it. */
export interface McpToolInfo {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: unknown;
  outputSchema?: unknown;
  annotations?: unknown;
}

/** pi-mcp's `CallToolResult`. */
export interface McpCallToolResult {
  content?: unknown[];
  structuredContent?: unknown;
  isError?: boolean;
}

interface McpClientLike {
  listTools(options?: { timeoutMs?: number }): Promise<McpToolInfo[]>;
}

/** pi's `McpServerConnection` (`extensions/mcp/runtime.ts`). */
export interface McpServerConnection {
  readonly entry: McpServerEntry;
  readonly timeoutMs: number;
  /** The tools it listed when it connected last. */
  readonly tools: readonly McpToolInfo[];
  /** Why it failed to connect last, a stdio server's stderr tail after the reason. */
  readonly error: string | undefined;
  /** The stderr of the last stdio server that failed to connect. */
  readonly stderrTail: string | undefined;
  /** `connecting`, `connected`, `failed`, `disconnected`, `needs-auth` or `closed`. */
  readonly state: string;
  /** Whether it was closed for good (its session ended, its server disabled or removed). */
  readonly closed: boolean;
  /** The connected client; connects first when it has none (again after a drop), joining a connect in progress. */
  getClient(): Promise<McpClientLike>;
  callTool(name: string, args: Record<string, unknown>, options: { timeoutMs?: number }): Promise<McpCallToolResult>;
  close(): Promise<void>;
}

/** pi's `McpOAuthCredentialStore`. */
export type McpCredentialStore = NonNullable<McpExtensionOptions["credentials"]>;

interface ConfigModule {
  loadMcpConfig(options: { agentDir: string; cwd: string; projectTrusted: boolean }): LoadedMcpConfig;
}

interface ServersModule {
  /** pi's check of one `mcpServers` entry: the config with aliases resolved, or why it is invalid. */
  validateMcpServerConfig(name: string, raw: unknown): McpServerEntry["config"] | string;
}

interface RuntimeModule {
  createDefaultTransport: McpTransportFactory;
  McpServerConnection: new (options: {
    entry: McpServerEntry;
    cwd: string;
    createTransport: McpTransportFactory;
    credentials: McpCredentialStore;
    onTools: (connection: McpServerConnection) => void;
    log?: object;
  }) => McpServerConnection;
  McpOAuthCredentialStore: new (backend: object, lockDir: string) => McpCredentialStore;
  McpServerLog: new (path: string) => object;
}

interface AuthStorageModule {
  FileAuthStorageBackend: new (path: string) => object;
}

/** pi's MCP code the daemon uses. */
export interface PiMcp {
  loadMcpConfig: ConfigModule["loadMcpConfig"];
  validateMcpServerConfig: ServersModule["validateMcpServerConfig"];
  createDefaultTransport: McpTransportFactory;
  McpServerConnection: RuntimeModule["McpServerConnection"];
  McpServerLog: RuntimeModule["McpServerLog"];
  /** The OAuth credentials of MCP servers in `<agentDir>/mcp-auth.json`, as pi keeps them. */
  credentialStore(agentDir: string): McpCredentialStore;
}

let loading: Promise<PiMcp> | undefined;

/** Imports pi's MCP code, once. */
export function loadPiMcp(): Promise<PiMcp> {
  loading ??= (async () => {
    const entry = import.meta.resolve("@earendil-works/pi-coding-agent");
    const load = (path: string) => import(new URL(path, entry).href);
    const [config, runtime, authStorage, servers] = (await Promise.all([
      load("./extensions/mcp/config.js"),
      load("./extensions/mcp/runtime.js"),
      load("./core/auth-storage.js"),
      load("./core/mcp-servers.js"),
    ])) as [ConfigModule, RuntimeModule, AuthStorageModule, ServersModule];
    return {
      loadMcpConfig: config.loadMcpConfig,
      validateMcpServerConfig: servers.validateMcpServerConfig,
      createDefaultTransport: runtime.createDefaultTransport,
      McpServerConnection: runtime.McpServerConnection,
      McpServerLog: runtime.McpServerLog,
      credentialStore: (agentDir) =>
        new runtime.McpOAuthCredentialStore(
          new authStorage.FileAuthStorageBackend(`${agentDir}/mcp-auth.json`),
          agentDir,
        ),
    };
  })();
  return loading;
}
