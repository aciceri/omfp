/**
 * Starts the TypeScript daemon (#396): the kernel (store, workspaces with their hosts, threads, registries), the
 * features (`features/index.ts`, then `options.features`), an HTTP server (`Bun.serve`) for the WebSocket protocol and
 * the web bundle, and the per-start secrets: the token (unless given), the keys of the widget and file bases, and the
 * connection numbering. `system.hello` reports the omfp workspace version as `daemon` and the installed pi SDK's as
 * `omp`; both are passed to telemetry (DMN-1455).
 *
 * The caller sets `PI_OFFLINE` and `PI_CODING_AGENT_DIR` before starting it (`main.ts` does): every host gets a copy of
 * the kernel's `process.env` as it is when the host starts (DMN-1274), and a thread host pins `PI_CODING_AGENT_DIR` to
 * its init's `agentDir` (DMN-1275).
 *
 * `stop` (DMN-1120, DMN-1071) refuses new connections and closes the open ones, then stops the kernel: its features hear
 * it first (the threads whose turn it cuts are marked interrupted, jobs are killed), every host stops for good, and
 * once the jobs' processes ended (a SIGKILL 2 s after the SIGTERM at most) the store closes. A second `stop` waits for
 * the first.
 */

import { timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ModelChoice } from "../contracts.ts";
import { FEATURES } from "../features/index.ts";
import type { Clock } from "../features/jobs/clock.ts";
import type { TelemetryVersions } from "../telemetry/sdk.ts";
import { CdpRelay } from "./cdp-relay.ts";
import { CLOSE_GOING_AWAY, Connection, type ConnectionContext, type SocketData } from "./connection.ts";
import type { Feature } from "./context.ts";
import { hostAllowed, originAllowed, serveHttp } from "./http.ts";
import { secret } from "./ids.ts";
import { Kernel } from "./kernel.ts";
import { claimDataDir, type DataDirClaim } from "./ownership.ts";
import { scriptVariables } from "./script-env.ts";
import type { HostTiming } from "./workspaces.ts";

/** The largest frame a client may send (`omfp_protocol::MAX_FRAME_BYTES`). */
const MAX_FRAME_BYTES = 16 * 1024 * 1024;
/** What a client may have buffered before its topics are dropped with `resync_required`. */
const OUTBOUND_LIMIT_BYTES = 8 * 1024 * 1024;
/** What a client's socket may buffer before the daemon closes it instead of writing more (PRT-630). */
const BUFFER_LIMIT_BYTES = 64 * 1024 * 1024;
/** Bun's backpressure limit, lifted as far as it goes: past it Bun silently drops every frame of the socket, responses
 * included, while the connection bounds what it buffers itself (PRT-023, PRT-630). */
const SOCKET_BACKPRESSURE_BYTES = 2 ** 31 - 1;
/** Connections that may wait for their `system.hello` at once; further upgrades get `503` (PRT-001). */
const UNAUTHENTICATED_CONNECTIONS = 64;

/** Longer than pi-ai's 15 s for an OAuth refresh already started, which a thread host's drain waits for (DMN-1710). */
export const DRAIN_MS = 20_000;
/** How long a graceful stop may take before the process exits anyway: past a thread host's drain (DMN-1713). */
export const STOP_GRACE_MS = 25_000;
const DEFAULT_TIMING: HostTiming = {
  deadlineMs: 10_000,
  drainMs: DRAIN_MS,
  heartbeatMs: 2_000,
  maxRestarts: 3,
  restartWindowMs: 60_000,
};

/** How to run a daemon. */
export interface DaemonOptions {
  /** Holds the store, the threads' sessions and pi's agent directory (`<dataDir>/pi-agent`). */
  dataDir: string;
  /** Workspace folders besides the workspaces root's, in the left column's order. */
  workspaces?: string[];
  /** The workspaces root, created if missing: every visible directory in it is a workspace; default: none. */
  home?: string;
  /** The user's config folder (`theme.css`); default: none (no user theme file: `theme.set` keeps it in memory). */
  configDir?: string;
  /** Default `127.0.0.1`. */
  hostname?: string;
  /** Default `0`: any free port. */
  port?: number;
  /** Default: a random token. */
  token?: string;
  /** The web bundle to serve at `/` (e.g. `ui/packages/app/dist`); without it only the API is served. */
  webDir?: string;
  /**
   * Origins whose pages may open a WebSocket besides the daemon's own (`http(s)://<Host>`), compared as strings: what
   * a browser sends, e.g. `https://omfp.example.ts.net`.
   */
  allowedOrigins?: string[];
  /**
   * The user's init file, loaded in every workspace host before the workspace's own, and alone in the user host
   * (its daemon-wide settings, DMN-1272); default: none.
   */
  userInit?: string;
  /** Omit Pi, including model, credential and prewarm services. Defaults to whether its packages are installed. */
  pi?: boolean;
  /** The model of Pi threads. Native threads use their own profile. */
  model?: ModelChoice;
  /** The thread host's module; default `src/hosts/thread.ts`. Tests pass a fake. */
  threadHost?: URL | string;
  /** The workspace host's module; default `src/hosts/workspace.ts`. Tests pass a fake. */
  workspaceHost?: URL | string;
  /** The user host's module; default `src/hosts/user.ts`. */
  userHost?: URL | string;
  /** Deadlines and restart policy of every host. */
  timing?: Partial<HostTiming>;
  /** What a client may have buffered before its topics are dropped with `resync_required`. */
  outboundLimitBytes?: number;
  /** What a client's socket may buffer before the daemon closes it instead of writing more (PRT-630); 64 MiB. */
  bufferLimitBytes?: number;
  /** Connections that may wait for their `system.hello` at once; default 64. */
  unauthenticatedConnections?: number;
  /** Receives one line per host failure; default: nothing. */
  log?: (line: string) => void;
  /** Features installed after the daemon's own (tests add theirs). */
  features?: readonly Feature[];
  /**
   * The time the jobs scheduler, the service backoff and the idle reaper follow; default the host's wall clock. Tests
   * pass a `ManualClock`.
   */
  clock?: Clock;
  /**
   * How long a thread host that nobody watches and that has nothing to do runs before it is stopped (DMN-034,
   * `features/lifecycle.ts`); default 15 minutes, `0` never stops one.
   */
  idleTimeoutMs?: number;
}

/** A running daemon. */
export interface Daemon {
  /** `ws://<host>:<port>/api/ws`. */
  url: string;
  token: string;
  port: number;
  /** The desktop's DevTools relay for agents (`ws://<host>:<port>/api/cdp?key=…`, `cdp-relay.ts`). */
  cdpUrl: string;
  /** Refuses new connections, closes the open ones, marks interrupted turns, stops every host, closes the store. */
  stop(): Promise<void>;
}

/** A missing optional installation is distinct from a broken manifest or a loader failure (DMN-1764). */
function hasPi(): boolean {
  try {
    import.meta.resolve("@earendil-works/pi-coding-agent");
    import.meta.resolve("@earendil-works/pi-ai");
    return true;
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ERR_MODULE_NOT_FOUND") return false;
    throw error;
  }
}

/** The versions shared by the protocol and all telemetry providers. */
export async function daemonVersions(pi = hasPi()): Promise<TelemetryVersions> {
  const [daemonVersion, piVersion] = await Promise.all([
    // The workspace version (ui/package.json, ENV-071), not the daemon package's own.
    manifest(new URL("../../../../package.json", import.meta.url)).then(({ version }) => version),
    pi ? installedVersion("@earendil-works/pi-coding-agent") : "unavailable",
  ]);
  return { daemonVersion, piVersion };
}

/** Starts a daemon. */
export async function startDaemon(options: DaemonOptions): Promise<Daemon> {
  const token = options.token ?? secret();
  const pi = options.pi !== false && hasPi();
  if (!pi && options.pi === true)
    throw new Error("Pi was requested but its packages are missing. No daemon started. Install Pi or choose --no-pi.");
  const versions = await daemonVersions(pi);
  // One daemon per data directory (DMN-936): claimed before the store opens or any feature recovers state.
  const claim = claimDataDir(options.dataDir);
  let kernel: Kernel | undefined;
  try {
    kernel = new Kernel({
      daemon: { ...options, pi },
      versions,
      paths: {
        dataDir: options.dataDir,
        home: options.home,
        userInit: options.userInit,
        configDir: options.configDir,
      },
      workspaces: options.workspaces ?? [],
      model: pi ? options.model : undefined,
      threadHost: options.threadHost ?? new URL("../hosts/thread.ts", import.meta.url),
      workspaceHost: options.workspaceHost ?? new URL("../hosts/workspace.ts", import.meta.url),
      userHost: options.userHost ?? new URL("../hosts/user.ts", import.meta.url),
      timing: {
        ...DEFAULT_TIMING,
        ...options.timing,
        // A caller's own deadline (a test's) bounds its drains too, unless it names a drain.
        drainMs: options.timing?.drainMs ?? options.timing?.deadlineMs ?? DRAIN_MS,
      },
      log: options.log ?? (() => {}),
    });
    kernel.install([...FEATURES, ...(options.features ?? [])]);
    return serve(options, kernel, claim, token, versions);
  } catch (error) {
    try {
      await kernel?.stop();
    } finally {
      claim.release();
    }
    throw error;
  }
}

/** Serves `kernel` over HTTP and WebSocket; the daemon's `stop` stops it and gives the data directory back. */
function serve(
  options: DaemonOptions,
  kernel: Kernel,
  claim: DataDirClaim,
  token: string,
  { daemonVersion, piVersion }: TelemetryVersions,
): Daemon {
  const expected = new Bun.CryptoHasher("sha256").update(token).digest();
  const tokenMatches = (candidate: string) =>
    timingSafeEqual(new Bun.CryptoHasher("sha256").update(candidate).digest(), expected);
  let connections = 0;
  let unauthenticated = 0;
  const maxUnauthenticated = options.unauthenticatedConnections ?? UNAUTHENTICATED_CONNECTIONS;
  // A desktop shell on the DevTools relay holds a permit too until its token checked out (DMN-1236).
  const relay = new CdpRelay(tokenMatches, {
    releasePermit: () => {
      unauthenticated--;
    },
  });
  const allowedOrigins = options.allowedOrigins ?? [];
  const context: ConnectionContext = {
    methods: kernel.methods,
    topics: kernel.topics,
    windows: kernel.windows,
    tokenMatches,
    hello: {
      daemon: daemonVersion,
      // The protocol's `omp` field names the agent runtime: here the pi SDK.
      omp: `pi ${piVersion}`,
      warnings: [],
      widgetBase: kernel.http.widgetBase,
      fileBase: kernel.http.fileBase,
    },
    nextNumber: () => ++connections,
    releasePermit: () => {
      unauthenticated--;
    },
    outboundLimitBytes: options.outboundLimitBytes ?? OUTBOUND_LIMIT_BYTES,
    bufferLimitBytes: options.bufferLimitBytes ?? BUFFER_LIMIT_BYTES,
    inlineImages: (topic) => {
      const thread = topic.startsWith("thread/") ? kernel.threads.get(topic.slice("thread/".length)) : undefined;
      return thread?.inlineImage.bind(thread);
    },
    watch: (topic, watching) =>
      topic.startsWith("thread/") ? kernel.threads.get(topic.slice("thread/".length))?.watch(watching) : undefined,
  };
  let stopping: Promise<void> | undefined;
  const open = new Set<Connection>();
  const webDir = options.webDir;
  const server = Bun.serve<SocketData>({
    hostname: options.hostname ?? "127.0.0.1",
    port: options.port ?? 0,
    fetch(request, server) {
      if (stopping !== undefined) return new Response("the daemon is shutting down", { status: 503 });
      // Only its own host names (DMN-935): a rebound name reaches nothing, not even a pre-login slot.
      if (!hostAllowed(request.headers.get("host"), server.port ?? 0, server.hostname ?? "", allowedOrigins)) {
        return new Response("host not allowed", { status: 403 });
      }
      const url = new URL(request.url);
      const { pathname } = url;
      if (pathname === "/api/cdp") {
        const cdp = relay.accept(url, request.headers.get("origin"));
        if (cdp === undefined) return new Response("not allowed", { status: 403 });
        if (cdp.cdp === "shell" && unauthenticated >= maxUnauthenticated) {
          return new Response("too many connections waiting to authenticate", { status: 503 });
        }
        if (!server.upgrade(request, { data: { connection: undefined, cdp } })) {
          return new Response("expected a WebSocket upgrade", { status: 400 });
        }
        if (cdp.cdp === "shell") unauthenticated++;
        return undefined;
      }
      if (pathname !== "/api/ws") {
        const routed = kernel.http.serve(request);
        if (routed === undefined) return serveHttp(request, webDir);
        return routed.catch((error: unknown) => {
          kernel.log(`${pathname}: ${error instanceof Error ? error.message : String(error)}`);
          return new Response("internal error", { status: 500 });
        });
      }
      if (!originAllowed(request.headers.get("origin"), request.headers.get("host"), allowedOrigins)) {
        return new Response("origin not allowed", { status: 403 });
      }
      // A connection holds its permit until `system.hello` checked its token or it closes (PRT-001).
      if (unauthenticated >= maxUnauthenticated) {
        return new Response("too many connections waiting for system.hello", { status: 503 });
      }
      if (!server.upgrade(request, { data: { connection: undefined } })) {
        return new Response("expected a WebSocket upgrade", { status: 400 });
      }
      unauthenticated++;
      return undefined;
    },
    websocket: {
      maxPayloadLength: MAX_FRAME_BYTES,
      backpressureLimit: SOCKET_BACKPRESSURE_BYTES,
      closeOnBackpressureLimit: false,
      open(socket) {
        if (stopping !== undefined) {
          socket.close(CLOSE_GOING_AWAY, "daemon shutting down");
          return;
        }
        if (socket.data.cdp !== undefined) {
          relay.open(socket);
          return;
        }
        const connection = new Connection(socket, context);
        socket.data.connection = connection;
        open.add(connection);
      },
      message(socket, message) {
        if (socket.data.cdp !== undefined) relay.message(socket, message);
        else socket.data.connection?.receive(message);
      },
      close(socket) {
        if (socket.data.cdp !== undefined) {
          relay.close(socket);
          return;
        }
        const connection = socket.data.connection;
        if (connection === undefined) return;
        connection.closed();
        open.delete(connection);
      },
    },
  });
  const hostname = server.hostname ?? "127.0.0.1";
  const host = hostname.includes(":") ? `[${hostname}]` : hostname;
  const cdpUrl = `ws://${host}:${server.port}/api/cdp?key=${relay.key}`;
  // The hosts (workers of this process, started from here on) reach the relay with it (`@omfp/browser`'s
  // `connect: "desktop"`); process-wide like PI_OFFLINE.
  process.env.OMFP_DESKTOP_CDP = cdpUrl;
  kernel.setScriptEnv(scriptVariables(hostname, server.port ?? 0, token));
  kernel.start();
  return {
    url: `ws://${host}:${server.port}/api/ws`,
    token,
    port: server.port ?? 0,
    cdpUrl,
    stop() {
      stopping ??= (async () => {
        for (const connection of open) connection.close(CLOSE_GOING_AWAY, "daemon shutting down");
        open.clear();
        try {
          await server.stop(true);
        } finally {
          try {
            await kernel.stop();
          } finally {
            // The directory is given back only once the store closed and the jobs' processes ended.
            claim.release();
          }
        }
      })();
      return stopping;
    },
  };
}

/** The `name` and `version` of a `package.json`. */
async function manifest(file: URL | string): Promise<{ name: unknown; version: string }> {
  const value: unknown = await Bun.file(file).json();
  const { name, version } = typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
  if (typeof version !== "string") throw new Error(`${String(file)} has no version`);
  return { name, version };
}

/** The version of the installed package `name`: its `package.json` is the nearest one above its entry point. */
async function installedVersion(name: string): Promise<string> {
  let dir = dirname(fileURLToPath(import.meta.resolve(name)));
  for (;;) {
    const file = join(dir, "package.json");
    if (existsSync(file)) {
      const found = await manifest(file).catch(() => undefined);
      if (found?.name === name) return found.version;
    }
    const parent = dirname(dir);
    if (parent === dir) throw new Error(`no package.json of ${name}`);
    dir = parent;
  }
}
