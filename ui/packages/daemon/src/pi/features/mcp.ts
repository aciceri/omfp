/**
 * MCP in thread sessions: pi's built-in MCP extension (`createMcpExtension`), with the workspace's servers as pi finds
 * them for the thread's folder (`features/mcp/servers.ts`), the daemon's `mcp-auth.json` and `mcp.log` in its agent
 * directory, and every server's tools declared to the model (`exposure: "direct"`) unless its entry chooses another
 * exposure. Tools are `mcp__<server>__<tool>`; `/mcp` works as in pi.
 *
 * The feature watches each connection's transport to tell the kernel what the session made of each server
 * (`mcp.servers`, DMN-1340: `connecting` from the session's start until it answers, `connected` with its tool count,
 * `failed` with the error and a stdio server's stderr tail, or once its connection closed), and reconnects servers on
 * request (`mcp.reconnect`, through pi's `/mcp reconnect <name>`). Connections run in the background: a thread's start
 * never waits for a server. pi's MCP code is loaded by a `session_start` handler that runs before the extension's own.
 * A thread with a tool list (AGT-502) connects only the servers it names a tool of (`mcp__<server>__…`).
 * OAuth credentials are pi's default store, `mcp-auth.json` of `PI_CODING_AGENT_DIR`, which the thread host sets to
 * its init's `agentDir` (the daemon's `<data>/pi-agent`): the store the kernel's MCP client reads too, so a sign-in in
 * a thread (`/mcp login`) or a token refresh holds for every thread and for `mcp.call` (DMN-1275).
 */

import { join } from "node:path";
import { createMcpExtension, type LoadedMcpConfig } from "@earendil-works/pi-coding-agent";
import { loadPiMcp, type McpTransport, type PiMcp } from "../../features/mcp/pi-mcp.ts";
import {
  type DeclaredMcpServer,
  isEnabled,
  McpThreadMethods,
  type ThreadMcpState,
  type ThreadServerState,
  workspaceMcpConfig,
} from "../../features/mcp/servers.ts";
import { Params } from "../../kernel/errors.ts";
import { RpcFailure } from "../../rpc.ts";
import type { ThreadFeature, ThreadHostContext } from "../feature.ts";
import { mcpServersOf, toolAllowlist } from "../tool-names.ts";

/** What one host's session knows of its servers. */
interface SessionMcp {
  /** The config the session loaded at its start. */
  config: LoadedMcpConfig | undefined;
  /** Per server, the state of its newest connection attempt. */
  states: Map<string, ThreadServerState>;
}

const sessions = new WeakMap<ThreadHostContext, SessionMcp>();

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** The most of a stdio server's stderr an error carries, as pi keeps it. */
const STDERR_TAIL_CHARS = 2_000;

/** The end of what a stdio transport's server wrote to stderr; nothing for another transport. */
function stderrTail(transport: McpTransport): string | undefined {
  const stderr: unknown = (transport as { stderr?: unknown }).stderr;
  if (typeof stderr !== "string") return undefined;
  const trimmed = stderr.trim();
  return trimmed === "" ? undefined : trimmed.slice(-STDERR_TAIL_CHARS);
}

/**
 * `transport` reporting into `state`: `connecting` until the server answers `initialize`, `connected` then, its tool
 * count once a `tools/list` walk ends, `failed` with the error (and the stdio server's stderr tail) when it cannot
 * connect or once its connection closed.
 */
function observed(transport: McpTransport, state: ThreadServerState): McpTransport {
  let initialize: unknown;
  /** Ids of the `tools/list` requests of the walk in progress. */
  const listing = new Set<unknown>();
  let counted = 0;
  /** The first reason it failed for. */
  let reason: string | undefined;
  /** Fails with the first reason, and the server's stderr as far as it was read (more may come until it closes). */
  const failed = (message: string) => {
    reason ??= message;
    state.state = "failed";
    const tail = stderrTail(transport);
    state.error = tail === undefined ? reason : `${reason}\n${tail}`;
  };
  const fail = (error: unknown) => {
    if (state.state === "connected") return;
    failed(error instanceof Error ? error.message : String(error));
  };
  transport.onMessage((message: unknown) => {
    if (!isObject(message) || !("id" in message)) return;
    if (message.id === initialize) {
      if (isObject(message.result)) {
        state.state = "connected";
        delete state.error;
      } else if (isObject(message.error)) {
        fail(new Error(String(message.error.message)));
      }
      return;
    }
    if (!listing.has(message.id)) return;
    listing.delete(message.id);
    const result = message.result;
    if (!isObject(result) || !Array.isArray(result.tools)) return;
    counted += result.tools.length;
    if (typeof result.nextCursor !== "string") state.tools = counted;
  });
  transport.onError(fail);
  transport.onClose(() => {
    if (state.state === "connected") failed("the connection closed");
    else fail(new Error("the connection closed"));
  });
  return {
    async start() {
      try {
        await transport.start();
      } catch (error) {
        fail(error);
        throw error;
      }
    },
    async send(message, options) {
      if (isObject(message) && "id" in message) {
        if (message.method === "initialize") initialize = message.id;
        if (message.method === "tools/list") {
          if (!isObject(message.params) || message.params.cursor === undefined) counted = 0;
          listing.add(message.id);
        }
      }
      try {
        await transport.send(message, options);
      } catch (error) {
        fail(error);
        throw error;
      }
    },
    close: () => transport.close(),
    onMessage: (listener) => transport.onMessage(listener),
    onError: (listener) => transport.onError(listener),
    onClose: (listener) => transport.onClose(listener),
    ...(transport.setProtocolVersion === undefined
      ? {}
      : { setProtocolVersion: (version: string) => transport.setProtocolVersion?.(version) }),
  };
}

function snapshot(session: SessionMcp): ThreadMcpState {
  return Object.fromEntries([...session.states].map(([name, state]) => [name, { ...state }]));
}

/** How long a session's start waits for the kernel's `mcp.declared`. */
const DECLARED_WAIT_MS = 2_000;

/** The servers the thread's workspace declares in its init files; none when the kernel does not answer in time. */
async function declaredServers(host: ThreadHostContext): Promise<DeclaredMcpServer[]> {
  const { promise: late, resolve } = Promise.withResolvers<undefined>();
  const timer = setTimeout(() => resolve(undefined), DECLARED_WAIT_MS);
  try {
    const answer = await Promise.race([host.callKernel("mcp.declared", {}), late]);
    if (isObject(answer) && Array.isArray(answer.servers)) return answer.servers as DeclaredMcpServer[];
  } catch {
    // A kernel without the method (or a test's) declares nothing.
  } finally {
    clearTimeout(timer);
  }
  return [];
}

export const mcpFeature: ThreadFeature = {
  name: "mcp",
  extension(pi, host) {
    const { agentDir } = host.init;
    const listed = toolAllowlist(host.init);
    const named = listed === undefined ? undefined : mcpServersOf(listed);
    const session: SessionMcp = { config: undefined, states: new Map() };
    sessions.set(host, session);
    let mcp: PiMcp | undefined;
    let declared: DeclaredMcpServer[] = [];
    const loaded = () => {
      if (mcp === undefined) throw new Error("pi's MCP code is not loaded yet");
      return mcp;
    };
    // Handlers run in registration order, each awaited: the extension's `session_start` finds the code loaded and
    // the servers the workspace's init files declare (none from a kernel that does not answer in time).
    pi.on("session_start", async () => {
      [mcp, declared] = await Promise.all([loadPiMcp(), declaredServers(host)]);
    });
    createMcpExtension({
      loadConfig: (ctx) => {
        const all = workspaceMcpConfig(loaded(), agentDir, ctx.cwd, declared);
        // A tool list connects only the servers it names a tool of (AGT-502): none for an empty one.
        const config = named === undefined ? all : { ...all, servers: all.servers.filter((e) => named.has(e.name)) };
        session.config = config;
        session.states.clear();
        // pi connects every enabled server as the session starts (DMN-1091).
        for (const entry of config.servers.filter(isEnabled)) session.states.set(entry.name, { state: "connecting" });
        return {
          ...config,
          servers: config.servers.map((entry) => ({
            ...entry,
            config: { exposure: "direct", ...entry.config },
          })),
        };
      },
      createTransport: (entry, cwd, authProvider) => {
        const state: ThreadServerState = { state: "connecting" };
        session.states.set(entry.name, state);
        return observed(loaded().createDefaultTransport(entry, cwd, authProvider), state);
      },
      logPath: join(agentDir, "mcp.log"),
    })(pi);
  },
  attach(host) {
    const session = sessions.get(host);
    if (session === undefined) return;
    host.endpoint.handle(McpThreadMethods.servers, () => snapshot(session));
    host.endpoint.handle(McpThreadMethods.reconnect, async (raw) => {
      const name = new Params("thread.mcp_reconnect", raw).optionalString("name");
      const enabled = (session.config?.servers ?? []).filter(isEnabled).map((entry) => entry.name);
      if (name !== undefined && !enabled.includes(name)) {
        throw new RpcFailure("not_found", `the thread's session has no enabled MCP server \`${name}\``);
      }
      for (const server of name === undefined ? enabled : [name]) {
        await host.session().prompt(`/mcp reconnect ${server}`);
      }
      return snapshot(session);
    });
  },
};
