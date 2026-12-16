/**
 * The shell's protocol client (03-protocol): one WebSocket on the daemon's `/api/ws`, `system.hello` as
 * {@link CLIENT_NAME}, requests answered by id, and the frames that follow. `omfp theme set` calls one method with
 * it; the tray and the desktop windows follow the `index` topic ({@link followIndex}): the threads, the settings.
 */

import type { IndexEvent, IndexSnapshot } from "@omfp/protocol";
import {
  answers,
  DEFAULT_LISTEN,
  defaultDataDir,
  formatAddress,
  parseAddress,
  reachable,
  readToken,
} from "./daemon.ts";

/** Client name announced in `system.hello`, recorded as provenance. */
export const CLIENT_NAME = "omfp/cli";
/** The protocol version spoken (PRT-004). */
export const PROTOCOL_VERSION = 1;
/** How long {@link followIndex} waits before it connects again. */
const RECONNECT_MS = 2_000;

/** Where to connect and with which token. */
export interface Target {
  url: string;
  token: string;
}

/** `ws(s)://host[:port]/api/ws` of a daemon given as `http(s)://`, `ws(s)://` or `host:port` (path ignored). */
export function websocketUrl(daemon: string): string {
  const url = new URL(daemon.includes("://") ? daemon : `http://${daemon}`);
  const scheme = url.protocol === "https:" || url.protocol === "wss:" ? "wss:" : "ws:";
  return `${scheme}//${url.host}/api/ws`;
}

/**
 * The target of `--daemon`, `--token`, `--data-dir`: `--daemon`, else the local daemon on its default address when one
 * answers there; `--token`, else the token file of the data directory.
 */
export async function resolveTarget(options: { daemon?: string; token?: string; dataDir?: string }): Promise<Target> {
  let url: string;
  if (options.daemon !== undefined) {
    url = websocketUrl(options.daemon);
  } else {
    const address = reachable(parseAddress(DEFAULT_LISTEN));
    if (!(await answers(address))) {
      throw new Error(
        `no daemon is running on ${formatAddress(address)}: start one with \`omfp daemon\` or \`omfp desktop\`, or pass --daemon <url>`,
      );
    }
    url = `ws://${formatAddress(address)}/api/ws`;
  }
  return { url, token: options.token ?? readToken(options.dataDir ?? defaultDataDir()) };
}

/** The error a method answered (`ok: false`), as opposed to a connection that failed or ended before its answer. */
export class MethodError extends Error {}

/** A frame from the daemon, as JSON. */
export type Frame = Record<string, unknown>;

/** One connection to a daemon. */
export class Connection {
  readonly #socket: WebSocket;
  readonly #waiting = new Map<string, { resolve(result: unknown): void; reject(error: Error): void }>();
  readonly #frames = new Set<(frame: Frame) => void>();
  #next = 0;
  #closed: Error | undefined;
  readonly #gone = Promise.withResolvers<Error>();

  private constructor(socket: WebSocket) {
    this.#socket = socket;
    socket.addEventListener("message", (event) => {
      let frame: Frame;
      try {
        frame = JSON.parse(String(event.data)) as Frame;
      } catch {
        return;
      }
      if (frame.type === "response" && typeof frame.id === "string") {
        const waiting = this.#waiting.get(frame.id);
        this.#waiting.delete(frame.id);
        if (frame.ok === true) waiting?.resolve(frame.result);
        else waiting?.reject(new MethodError(describeError(frame.error)));
        return;
      }
      for (const listener of this.#frames) listener(frame);
    });
    socket.addEventListener("close", () => this.#end(new Error("the daemon closed the connection")));
  }

  /** Connects to `target` and says `system.hello` (PRT-001). */
  static async open(target: Target, client = CLIENT_NAME): Promise<Connection> {
    const socket = new WebSocket(target.url);
    const opened = Promise.withResolvers<void>();
    socket.addEventListener("open", () => opened.resolve(), { once: true });
    socket.addEventListener("error", () => opened.reject(new Error(`cannot connect to the daemon at ${target.url}`)), {
      once: true,
    });
    await opened.promise;
    const connection = new Connection(socket);
    try {
      await connection.call("system.hello", { token: target.token, protocol: PROTOCOL_VERSION, client });
    } catch (error) {
      connection.close();
      throw new Error(`system.hello failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    return connection;
  }

  /** Calls `method`; resolves with its result. */
  call(method: string, params: unknown): Promise<unknown> {
    if (this.#closed !== undefined) return Promise.reject(this.#closed);
    const id = String(++this.#next);
    const { promise, resolve, reject } = Promise.withResolvers<unknown>();
    this.#waiting.set(id, { resolve, reject });
    this.#socket.send(JSON.stringify({ type: "request", id, method, params }));
    return promise;
  }

  /** Hears every frame that is not a response; the returned function stops it. */
  onFrame(listener: (frame: Frame) => void): () => void {
    this.#frames.add(listener);
    return () => this.#frames.delete(listener);
  }

  /** Resolves once the connection is gone, with why. */
  closed(): Promise<Error> {
    return this.#gone.promise;
  }

  close(): void {
    this.#socket.close();
    this.#end(new Error("the connection was closed"));
  }

  #end(error: Error): void {
    if (this.#closed !== undefined) return;
    this.#closed = error;
    for (const waiting of this.#waiting.values()) waiting.reject(error);
    this.#waiting.clear();
    this.#gone.resolve(error);
  }
}

/** `<message> (<code>)` of an error body. */
function describeError(error: unknown): string {
  if (typeof error !== "object" || error === null) return "failed";
  const message = Reflect.get(error, "message");
  const code = Reflect.get(error, "code");
  return `${typeof message === "string" ? message : "failed"}${typeof code === "string" ? ` (${code})` : ""}`;
}

/** Sends `css` (`null`: no user theme) to `target`'s `theme.set` on a connection of its own. */
export async function setTheme(target: Target, css: string | null): Promise<void> {
  const connection = await Connection.open(target);
  try {
    await connection.call("theme.set", { css });
  } finally {
    connection.close();
  }
}

/** What {@link followIndex} hands on. */
export interface IndexFollower {
  /** The topic's state, at each subscription. */
  state(state: IndexSnapshot): void;
  /** Each event of the topic after it. */
  event(event: IndexEvent): void;
  /** The current snapshot is no longer authoritative: before a resubscribe or after a lost connection. */
  stale?(): void;
  /** Why it lost the daemon: once until it follows again. */
  failed(error: Error): void;
}

/**
 * Follows the daemon's `index` topic at `target` (DMN-129): its state at each subscription, subscribing again after
 * `resync_required`, then its events; connects again after {@link RECONNECT_MS} when the connection fails, until the
 * returned function stops it.
 */
export function followIndex(target: Target, follower: IndexFollower): () => void {
  let stopped = false;
  let said = false;
  let connection: Connection | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  const run = async () => {
    try {
      const open = await Connection.open(target);
      connection = open;
      if (stopped) {
        open.close();
        return;
      }
      // The daemon's own protocol, trusted as it types its frames.
      const subscribe = async () => {
        const subscribed = (await open.call("subscribe", { topic: "index" })) as { state: IndexSnapshot };
        said = false;
        follower.state(subscribed.state);
      };
      open.onFrame((frame) => {
        if (frame.topic !== "index") return;
        if (frame.type === "resync_required") {
          follower.stale?.();
          void subscribe().catch(() => open.close());
        } else follower.event(frame.event as IndexEvent);
      });
      await subscribe();
      throw await open.closed();
    } catch (error) {
      if (stopped) return;
      follower.stale?.();
      if (!said) follower.failed(error instanceof Error ? error : new Error(String(error)));
      said = true;
      retry = setTimeout(run, RECONNECT_MS);
    }
  };
  void run();
  return () => {
    stopped = true;
    clearTimeout(retry);
    connection?.close();
  };
}
