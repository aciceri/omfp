/**
 * The shell's protocol client (03-protocol): one WebSocket on the daemon's `/api/ws`, `system.hello` as
 * {@link CLIENT_NAME}, requests answered by id, and the frames that follow. `omfp theme set` calls one method with
 * it; the tray follows the `index` topic; the desktop window follows the daemon's settings.
 */

import {
  answers,
  DEFAULT_LISTEN,
  defaultDataDir,
  formatAddress,
  parseAddress,
  reachable,
  readToken,
} from "./daemon.ts";

/** Client name announced in `system.hello`, recorded as provenance (PRT-033). */
export const CLIENT_NAME = "omfp/cli";
/** The protocol version spoken (PRT-004). */
export const PROTOCOL_VERSION = 1;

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
        else waiting?.reject(new Error(describeError(frame.error)));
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
