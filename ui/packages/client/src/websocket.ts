/**
 * {@link Transport} over the standard `WebSocket` API (the browser's, or Bun's global). A browser sends the page's
 * `Origin`, which the daemon checks (PRT-003); Bun sends none, which the daemon accepts as a non-browser client.
 */

import { type Connector, describeClosed, type Transport, TransportError, type TransportListener } from "./transport.ts";

/** A {@link Connector} opening a WebSocket to `url` (`ws://host:port/api/ws`) for every attempt. */
export function webSocketConnector(url: string): Connector {
  return (listener) => new WebSocketTransport(url, listener);
}

class WebSocketTransport implements Transport {
  readonly #socket: WebSocket | undefined;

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
      listener.opened();
    };
    socket.onmessage = (event: MessageEvent<unknown>) => {
      // The protocol has text frames only.
      if (typeof event.data === "string") {
        try {
          listener.received(event.data);
        } catch (error) {
          console.error("DEBUG-WS received threw", error, event.data.slice(0, 2000));
          throw error;
        }
      }
    };
    socket.onclose = (event: CloseEvent) => {
      const closed = { code: event.code, reason: event.reason };
      console.error("DEBUG-WS close", event.code, JSON.stringify(event.reason), event.wasClean, new Error().stack);
      if (opened) {
        listener.closed(closed);
      } else {
        listener.failed(`cannot connect: ${describeClosed(closed)}`);
      }
    };
    // An error is always followed by a close event, which carries the details.
    socket.onerror = (event) => console.error("DEBUG-WS error", event, (event as ErrorEvent).message);
  }

  send(text: string): void {
    const socket = this.#socket;
    if (socket === undefined || socket.readyState !== WebSocket.OPEN) {
      throw new TransportError("the WebSocket is not open");
    }
    socket.send(text);
  }

  close(): void {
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
}
