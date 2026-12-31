/**
 * A Chrome DevTools Protocol client over one WebSocket (Bun's), to a browser's endpoint
 * (`ws://…/devtools/browser/<id>`): commands answered by id, and events. Attached targets use flat sessions: a
 * command of a page carries its `sessionId`, and so do its events. Nothing here knows how the browser was obtained.
 */

/** A failed CDP command: the browser's error message, naming the method. */
export class CdpError extends Error {
  override name = "CdpError";
}

/** One CDP event: its method, params, and the session of the target it comes from (none for the browser's own). */
export type CdpListener = (method: string, params: Record<string, unknown>, sessionId: string | undefined) => void;

interface Pending {
  method: string;
  resolve(result: unknown): void;
  reject(error: Error): void;
}

/** How long opening the socket may take. */
const CONNECT_MS = 10_000;

export class Cdp {
  readonly #socket: WebSocket;
  readonly #pending = new Map<number, Pending>();
  readonly #listeners = new Set<CdpListener>();
  #next = 1;
  #closed: Error | undefined;

  private constructor(socket: WebSocket) {
    this.#socket = socket;
    socket.addEventListener("message", (event) => this.#receive(String(event.data)));
    socket.addEventListener("close", () => this.#close(new CdpError("the browser's connection closed")));
  }

  /** Connects to the browser endpoint `url` (`ws://` or `wss://`). */
  static async connect(url: string, signal?: AbortSignal): Promise<Cdp> {
    signal?.throwIfAborted();
    const socket = new WebSocket(url);
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const timer = setTimeout(() => reject(new CdpError(`no answer from ${url} within ${CONNECT_MS} ms`)), CONNECT_MS);
    const stop = () => reject(signal?.reason);
    signal?.addEventListener("abort", stop, { once: true });
    socket.addEventListener("open", () => resolve(), { once: true });
    socket.addEventListener("error", () => reject(new CdpError(`cannot connect to ${url}`)), { once: true });
    try {
      await promise;
    } catch (error) {
      socket.close();
      throw error;
    } finally {
      signal?.removeEventListener("abort", stop);
      clearTimeout(timer);
    }
    return new Cdp(socket);
  }

  /** Whether the connection is closed. */
  get closed(): boolean {
    return this.#closed !== undefined;
  }

  /** Sends `method` (to the target of `sessionId`, else to the browser) and resolves with its result. */
  send<T = Record<string, unknown>>(method: string, params: object = {}, sessionId?: string): Promise<T> {
    if (this.#closed !== undefined) return Promise.reject(this.#closed);
    const id = this.#next++;
    const { promise, resolve, reject } = Promise.withResolvers<T>();
    this.#pending.set(id, { method, resolve: resolve as (result: unknown) => void, reject });
    this.#socket.send(
      JSON.stringify(sessionId === undefined ? { id, method, params } : { id, method, params, sessionId }),
    );
    return promise;
  }

  /** Hears every event; the returned function stops it. */
  on(listener: CdpListener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** Closes the connection; commands in flight fail. */
  close(): void {
    this.#close(new CdpError("the browser's connection was closed"));
    this.#socket.close();
  }

  #receive(data: string): void {
    const message = JSON.parse(data) as {
      id?: number;
      result?: unknown;
      error?: { message: string };
      method?: string;
      params?: Record<string, unknown>;
      sessionId?: string;
    };
    if (message.id !== undefined) {
      const pending = this.#pending.get(message.id);
      if (pending === undefined) return;
      this.#pending.delete(message.id);
      if (message.error !== undefined) pending.reject(new CdpError(`${pending.method}: ${message.error.message}`));
      else pending.resolve(message.result);
      return;
    }
    if (message.method === undefined) return;
    for (const listener of this.#listeners) listener(message.method, message.params ?? {}, message.sessionId);
  }

  #close(error: Error): void {
    if (this.#closed !== undefined) return;
    this.#closed = error;
    for (const pending of this.#pending.values()) pending.reject(error);
    this.#pending.clear();
  }
}
