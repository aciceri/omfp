/**
 * {@link Transport} over the standard `WebSocket` API (the browser's, or Bun's global). A browser sends the page's
 * `Origin`, which the daemon checks (PRT-003); Bun sends none, which the daemon accepts as a non-browser client.
 */

import { type Connector, describeClosed, type Transport, TransportError, type TransportListener } from "./transport.ts";

/** A {@link Connector} opening a WebSocket to `url` (`ws://host:port/api/ws`) for every attempt. */
export function webSocketConnector(url: string): Connector {
  return (listener) => new WebSocketTransport(url, listener);
}

/**
 * Where the socket's events reach the listener: in Bun, on the next turn of the event loop, outside the socket's read.
 * Code that spins Bun's event loop while it runs (`expect(promise).rejects` and `.resolves` of `bun:test` do) from the
 * microtasks of a message handler reads the same socket again, into the receive buffer the interrupted read is still
 * parsing: Bun then fails the connection (a protocol error on bytes the daemon never sent, close 1006). A browser
 * dispatches every event as a task of its own: there they run at once.
 */
const defer: ((run: () => void) => void) | undefined =
  typeof setImmediate === "function" ? (run) => setImmediate(run) : undefined;

class WebSocketTransport implements Transport {
  readonly #socket: WebSocket | undefined;
  /** The socket's events not yet handed to the listener, in order. */
  readonly #events: (() => void)[] = [];
  #closed = false;

  constructor(url: string, listener: TransportListener) {
    let socket: WebSocket;
    try {
      socket = new WebSocket(url);
    } catch (error) {
      // Callbacks must not run inside the connector call.
      const message = error instanceof Error ? error.message : String(error);
      queueMicrotask(() => listener.failed(`cannot connect: ${message}`));
      this.#socket = undefined;
      return;
    }
    this.#socket = socket;
    let opened = false;
    socket.binaryType = "arraybuffer";
    socket.onopen = () => {
      opened = true;
      this.#post(() => listener.opened());
    };
    socket.onmessage = (event: MessageEvent<unknown>) => {
      // The protocol has text frames only.
      const { data } = event;
      if (typeof data === "string") {
        this.#post(() => listener.received(data));
      }
    };
    socket.onclose = (event: CloseEvent) => {
      const closed = { code: event.code, reason: event.reason };
      if (opened) {
        this.#post(() => listener.closed(closed));
      } else {
        this.#post(() => listener.failed(`cannot connect: ${describeClosed(closed)}`));
      }
    };
    // An error is always followed by a close event, which carries the details.
    socket.onerror = null;
  }

  send(text: string): void {
    const socket = this.#socket;
    if (socket === undefined || socket.readyState !== WebSocket.OPEN) {
      throw new TransportError("the WebSocket is not open");
    }
    socket.send(text);
  }

  close(): void {
    this.#closed = true;
    this.#events.length = 0;
    const socket = this.#socket;
    if (socket === undefined) {
      return;
    }
    socket.onopen = null;
    socket.onmessage = null;
    socket.onclose = null;
    socket.onerror = null;
    socket.close(1000);
  }

  /** Hands one event to the listener, now or deferred (see {@link defer}). */
  #post(event: () => void): void {
    if (defer === undefined) {
      event();
      return;
    }
    this.#events.push(event);
    if (this.#events.length === 1) {
      defer(() => this.#next());
    }
  }

  /** Delivers the oldest deferred event, one per turn like the socket's own dispatch (the host's microtasks run in
   * between), after scheduling the next one so that a listener that throws does not stall the rest. */
  #next(): void {
    const event = this.#events.shift();
    if (this.#events.length > 0) {
      defer?.(() => this.#next());
    }
    if (event !== undefined && !this.#closed) {
      event();
    }
  }
}
