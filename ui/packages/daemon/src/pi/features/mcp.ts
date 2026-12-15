/**
 * MCP in thread sessions: pi's built-in MCP extension (`createMcpExtension`), with the workspace's servers as pi finds
 * them for the thread's folder (`features/mcp/servers.ts`), the daemon's `mcp-auth.json` and `mcp.log` in its agent
 * directory, and every server's tools declared to the model (`exposure: "direct"`) unless its entry chooses another
 * exposure. Tools are `mcp__<server>__<tool>`; `/mcp` works as in pi. Pi 1.10 leaves direct-only servers out
 * of its pending namespaces, so the feature declares them while connecting (AGT-528). Codemode can then wait
 * for tools of the server a script names, without changing their exposure or blocking unrelated scripts.
 *
 * The feature watches each connection's transport to tell the kernel what the session made of each server
 * (`mcp.servers`, DMN-1650: `connecting` from the session's start until it answers, `connected` with its tool count,
 * `failed` with the error and a stdio server's stderr tail, or once its connection closed), and reconnects servers on
 * request (`mcp.reconnect`, through pi's `/mcp reconnect <name>`). Connections run in the background: a thread's start
 * never waits for a server.
 *
 * pi leaves a server whose connection dropped disconnected until something calls it; the feature reconnects it at once
 * instead (DMN-1651, DMN-1421..DMN-1424): 1 s after the drop, then after waits doubling up to 30 s while attempts fail, the wait
 * starting over once it connected. Each attempt is pi's own (`McpServerConnection.getClient`, so its tools come back
 * as after a call), reported `connecting` while it runs and `failed` with its error until the next. Reconnects stop
 * when the session shuts down (the host stopped, a reload), when pi closed the connection (its server disabled or
 * removed) and when the server needs a sign-in. A server that never connected is left to `/mcp reconnect` and calls.
 * pi gives an extension no handle on its connections: `createTransport` is called as a method of the connection that
 * wants a transport (pi's `connectOnce`), which is how the feature finds it. The waits go through a
 * `McpReconnectTimer` (`createMcpFeature`), so tests fire them by hand. pi's MCP code is loaded by a `session_start` handler that runs before the extension's own.
 * A thread with a tool list (AGT-502) connects only the servers it names a tool of (`mcp__<server>__…`).
 * OAuth credentials are pi's default store, `mcp-auth.json` of `PI_CODING_AGENT_DIR`, which the thread host sets to
 * its init's `agentDir` (the daemon's `<data>/pi-agent`): the store the kernel's MCP client reads too, so a sign-in in
 * a thread (`/mcp login`) or a token refresh holds for every thread and for `mcp.call` (DMN-1275).
 */

import { join } from "node:path";
import { createMcpExtension, type ExtensionAPI, type LoadedMcpConfig } from "@earendil-works/pi-coding-agent";
import { isObject } from "@omfp/core";
import { loadPiMcp, type McpServerConnection, type McpTransport, type PiMcp } from "../../features/mcp/pi-mcp.ts";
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
import { MCP_TOOL_PREFIX, mcpServersOf, toolAllowlist } from "../tool-names.ts";
import { requireUsableModel } from "./models.ts";

/** What one host's session knows of its servers. */
interface SessionMcp {
  /** The config the session loaded at its start. */
  config: LoadedMcpConfig | undefined;
  /** Per server, the state of its newest connection attempt. */
  states: Map<string, ThreadServerState>;
}

const sessions = new WeakMap<ThreadHostContext, SessionMcp>();

/** The most of a stdio server's stderr an error carries, as pi keeps it. */
const STDERR_TAIL_CHARS = 2_000;

/** The end of what a stdio transport's server wrote to stderr; nothing for another transport. */
function stderrTail(transport: McpTransport): string | undefined {
  const stderr: unknown = (transport as { stderr?: unknown }).stderr;
  if (typeof stderr !== "string") return undefined;
  const trimmed = stderr.trim();
  return trimmed === "" ? undefined : trimmed.slice(-STDERR_TAIL_CHARS);
}

/** What `observed` tells of a connection's life. */
interface ConnectionHooks {
  /** The server completed legacy initialization or stateless discovery. */
  connected(): void;
  /** The connection closed after the server connected. */
  dropped(): void;
}

const STATELESS_VERSION = "2026-07-28";

/** Pi can retry discovery on a fresh stdio transport for the same connection. */
interface Negotiation {
  initializeRejection: string | undefined;
}

/**
 * `transport` reporting into `state`: `connecting` until the server answers `initialize` or `server/discover`,
 * `connected` then, its tool count once a `tools/list` walk ends, `failed` with the error (and the stdio server's
 * stderr tail) when it cannot connect or once its connection closed.
 */
function observed(
  transport: McpTransport,
  state: ThreadServerState,
  hooks: ConnectionHooks,
  negotiation: Negotiation,
): McpTransport {
  let handshake: { id: unknown; method: "initialize" | "server/discover" } | undefined;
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
    if (handshake !== undefined && message.id === handshake.id) {
      const { method } = handshake;
      handshake = undefined;
      const result = message.result;
      const ready =
        isObject(result) &&
        (method === "initialize"
          ? result.protocolVersion !== STATELESS_VERSION
          : Array.isArray(result.supportedVersions) &&
            result.supportedVersions.includes(STATELESS_VERSION) &&
            result.supportedVersions.every((version) => typeof version === "string") &&
            isObject(result.capabilities) &&
            (result.instructions === undefined || typeof result.instructions === "string"));
      if (ready) {
        reason = undefined;
        negotiation.initializeRejection = undefined;
        state.state = "connected";
        delete state.error;
        hooks.connected();
      } else if (isObject(message.error)) {
        // Rejected initialization is not terminal: Pi can still try discovery before closing the transport.
        const error = String(message.error.message);
        if (method === "initialize") {
          reason ??= error;
          negotiation.initializeRejection = reason;
        } else failed(error);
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
    if (state.state === "connected") {
      failed("the connection closed");
      hooks.dropped();
    } else fail(new Error("the connection closed"));
  });
  // Keep the actual transport: Pi checks its class for stdio stderr and `sendsHeaders` for HTTP tool arguments.
  const start = transport.start.bind(transport);
  transport.start = async () => {
    try {
      await start();
    } catch (error) {
      fail(error);
      throw error;
    }
  };
  const send = transport.send.bind(transport);
  transport.send = async (message, options) => {
    if (isObject(message) && "id" in message) {
      const { method } = message;
      // Once connected, `server/discover` is a stateless ping, not a second connection attempt.
      if (state.state !== "connected" && (method === "initialize" || method === "server/discover")) {
        handshake = { id: message.id, method };
        if (method === "initialize") {
          negotiation.initializeRejection = undefined;
        } else {
          reason ??= negotiation.initializeRejection;
          state.state = "connecting";
          delete state.error;
        }
      }
      if (method === "tools/list") {
        if (!isObject(message.params) || message.params.cursor === undefined) counted = 0;
        listing.add(message.id);
      }
    }
    try {
      await send(message, options);
    } catch (error) {
      fail(error);
      throw error;
    }
  };
  return transport;
}

/** Waits of the feature's reconnects: `schedule` calls `fire` once, `delayMs` from now; its result cancels it. */
export interface McpReconnectTimer {
  schedule(delayMs: number, fire: () => void): () => void;
}

/** `McpReconnectTimer` on `setTimeout`, never keeping a worker alive. */
const systemTimer: McpReconnectTimer = {
  schedule(delayMs, fire) {
    const handle = setTimeout(fire, delayMs);
    handle.unref?.();
    return () => clearTimeout(handle);
  },
};

/** The wait before the first reconnect of a dropped server, and the longest one between failed attempts. */
export const RECONNECT_FIRST_MS = 1_000;
export const RECONNECT_MAX_MS = 30_000;

function isConnection(value: unknown): value is McpServerConnection {
  return isObject(value) && typeof value.getClient === "function" && "closed" in value;
}

/** Supplement Pi's pending namespaces for direct tools it hasn't registered yet. */
function declareDirectPending(pi: ExtensionAPI, connection: McpServerConnection): void {
  const { name: server, config } = connection.entry;
  const exposures = new Set([config.exposure ?? "codemode", ...Object.values(config.toolExposure ?? {})]);
  if (!exposures.has("direct") || exposures.has("codemode") || exposures.has("deferred")) return;

  // Match pi-mcp's namespace: MCP server names may have hyphens, but tool names use underscores.
  const name = `${MCP_TOOL_PREFIX}${server.replaceAll("-", "_")}`;
  if (
    pi.getPendingNamespaces().some(({ namespace }) => namespace.name === name) ||
    pi.getAllTools().some(({ namespace }) => namespace?.name === name)
  ) {
    return;
  }
  // The transport factory runs inside getClient's open(). Join its existing promise after Pi assigns it.
  // It settles only after onTools registers the tools (or the attempt fails), across transport fallbacks.
  pi.registerPendingNamespace(
    { name, aliases: [server] },
    Promise.resolve().then(() => connection.getClient()),
  );
}

/** One dropped server being reconnected: the next wait, and how to cancel the one scheduled. */
interface Retry {
  delayMs: number;
  cancel: (() => void) | undefined;
}

/** The reconnects of one session's dropped servers (DMN-1651, DMN-1421..DMN-1424). */
class Reconnects {
  readonly #retries = new Map<string, Retry>();
  #stopped = false;

  constructor(
    private readonly timer: McpReconnectTimer,
    private readonly states: Map<string, ThreadServerState>,
  ) {}

  /** `name` connected: its next drop waits the first wait again. */
  connected(name: string): void {
    this.#retries.get(name)?.cancel?.();
    this.#retries.delete(name);
  }

  /** `name`'s connection dropped: reconnects it after the wait. */
  dropped(name: string, connection: McpServerConnection | undefined): void {
    if (this.#stopped || connection === undefined || connection.closed) return;
    let retry = this.#retries.get(name);
    if (retry === undefined) {
      retry = { delayMs: RECONNECT_FIRST_MS, cancel: undefined };
      this.#retries.set(name, retry);
    }
    this.#schedule(name, retry, connection);
  }

  /** Cancels every wait; nothing reconnects any more. */
  stop(): void {
    this.#stopped = true;
    for (const retry of this.#retries.values()) retry.cancel?.();
    this.#retries.clear();
  }

  #current(name: string, retry: Retry, connection: McpServerConnection): boolean {
    return !this.#stopped && !connection.closed && this.#retries.get(name) === retry;
  }

  #schedule(name: string, retry: Retry, connection: McpServerConnection): void {
    retry.cancel?.();
    retry.cancel = this.timer.schedule(retry.delayMs, () => {
      retry.cancel = undefined;
      void this.#attempt(name, retry, connection);
    });
  }

  async #attempt(name: string, retry: Retry, connection: McpServerConnection): Promise<void> {
    if (!this.#current(name, retry, connection)) return;
    try {
      await connection.getClient();
      this.connected(name);
    } catch (error) {
      if (!this.#current(name, retry, connection) || connection.state === "needs-auth") {
        if (this.#retries.get(name) === retry) this.#retries.delete(name);
        return;
      }
      // The transport's report keeps a stdio server's stderr; pi's reason says more than a bare close (a timeout).
      const state = this.states.get(name);
      if (state !== undefined && (state.state !== "failed" || state.error === "the connection closed")) {
        state.state = "failed";
        state.error = connection.error ?? (error instanceof Error ? error.message : String(error));
      }
      retry.delayMs = Math.min(retry.delayMs * 2, RECONNECT_MAX_MS);
      this.#schedule(name, retry, connection);
    }
  }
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

/** The MCP feature; `timer` runs the waits between reconnects (the system's by default). */
export function createMcpFeature(options: { timer?: McpReconnectTimer } = {}): ThreadFeature {
  const timer = options.timer ?? systemTimer;
  return {
    name: "mcp",
    extension(pi, host) {
      const { agentDir } = host.init;
      const listed = toolAllowlist(host.init);
      const named = listed === undefined ? undefined : mcpServersOf(listed);
      const session: SessionMcp = { config: undefined, states: new Map() };
      sessions.set(host, session);
      let mcp: PiMcp | undefined;
      let declared: DeclaredMcpServer[] = [];
      let reconnects = new Reconnects(timer, session.states);
      const negotiations = new WeakMap<McpServerConnection, Negotiation>();
      const loaded = () => {
        if (mcp === undefined) throw new Error("pi's MCP code is not loaded yet");
        return mcp;
      };
      // Handlers run in registration order, each awaited: the extension's `session_start` finds the code loaded and
      // the servers the workspace's init files declare (none from a kernel that does not answer in time).
      pi.on("session_start", async () => {
        [mcp, declared] = await Promise.all([loadPiMcp(), declaredServers(host)]);
      });
      pi.on("session_shutdown", () => reconnects.stop());
      createMcpExtension({
        loadConfig: (ctx) => {
          const all = workspaceMcpConfig(loaded(), agentDir, ctx.cwd, declared);
          // A tool list connects only the servers it names a tool of (AGT-502): none for an empty one.
          const config = named === undefined ? all : { ...all, servers: all.servers.filter((e) => named.has(e.name)) };
          session.config = config;
          session.states.clear();
          reconnects.stop();
          reconnects = new Reconnects(timer, session.states);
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
        // A function, not an arrow: pi calls it as a method of the connection wanting the transport.
        createTransport: function (this: unknown, entry, cwd, authProvider) {
          const connection = isConnection(this) ? this : undefined;
          const state: ThreadServerState = { state: "connecting" };
          session.states.set(entry.name, state);
          const owner = reconnects;
          const negotiation = (connection === undefined ? undefined : negotiations.get(connection)) ?? {
            initializeRejection: undefined,
          };
          if (connection !== undefined) {
            negotiations.set(connection, negotiation);
            declareDirectPending(pi, connection);
          }
          return observed(
            loaded().createDefaultTransport(entry, cwd, authProvider),
            state,
            {
              connected: () => owner.connected(entry.name),
              dropped: () => owner.dropped(entry.name, connection),
            },
            negotiation,
          );
        },
        logPath: join(agentDir, "mcp.log"),
      })(pi);
    },
    attach(host) {
      if (!sessions.has(host)) return;
      // Looked up at each call: a reload of the session runs the extension again, with a new `SessionMcp`.
      const current = () => sessions.get(host) ?? { config: undefined, states: new Map() };
      host.endpoint.handle(McpThreadMethods.servers, () => snapshot(current()));
      host.endpoint.handle(McpThreadMethods.reconnect, async (raw) => {
        const session = current();
        const name = new Params("thread.mcp_reconnect", raw).optionalString("name");
        const enabled = (session.config?.servers ?? []).filter(isEnabled).map((entry) => entry.name);
        if (name !== undefined && !enabled.includes(name)) {
          throw new RpcFailure("not_found", `the thread's session has no enabled MCP server \`${name}\``);
        }
        for (const server of name === undefined ? enabled : [name]) {
          // If the slash command ever falls through to a model turn, it must not use a blocked model's fallback.
          requireUsableModel(host);
          await host.session().prompt(`/mcp reconnect ${server}`);
        }
        return snapshot(current());
      });
    },
  };
}

export const mcpFeature: ThreadFeature = createMcpFeature();
