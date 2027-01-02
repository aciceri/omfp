/** Native peer sessions (PRT-634). Only the user host supplies targets. Each browser socket has a
 * private upstream; this kernel never follows the peer's own imports or copies its model. */
import { isObject } from "@omfp/core";
import type { ServerWebSocket } from "bun";
import { decodeHelloResult, decodeServerFrame } from "../../../client/src/decode.ts";
import type { PeerTarget } from "../contracts.ts";
import { RpcFailure } from "../rpc.ts";
import { CLOSE_GOING_AWAY, CLOSE_TOO_SLOW, HELLO_TIMEOUT_MS, type SocketData } from "./connection.ts";

export interface Peer extends PeerTarget {
  lifetime: AbortController;
}

/**
 * The user host's `user.peers` as the kernel takes it (DMN-1717): a target nothing can connect to fails the host that
 * sent it, not a window's later connection to it. The error names no value: one of them is a token.
 */
export function parsePeers(payload: unknown): PeerTarget[] {
  const targets = Array.isArray(payload) ? payload : [undefined];
  return targets.map((target: unknown) => {
    const { method, origin, token } = isObject(target) ? target : {};
    const url = typeof origin === "string" ? URL.parse(origin) : null;
    if (
      typeof method === "string" &&
      typeof token === "string" &&
      typeof origin === "string" &&
      // An origin and nothing else: paths are appended to it, and credentials travel in the hello only.
      url?.origin === origin &&
      (url.protocol === "https:" || url.protocol === "http:")
    ) {
      return { method, origin, token };
    }
    throw new RpcFailure(
      "bad_request",
      "the host's peers need a list of `{ method, origin, token }` with HTTP origins",
    );
  });
}

/** A credentials-only change revokes old connections too, but a reload of identical declarations doesn't. */
export class Peers {
  #targets = new Map<string, Peer>();

  update(targets: PeerTarget[]): void {
    const next = new Map<string, Peer>();
    for (const target of targets) {
      const old = this.#targets.get(target.method);
      next.set(
        target.method,
        old?.origin === target.origin && old.token === target.token
          ? old
          : { ...target, lifetime: new AbortController() },
      );
    }
    for (const [method, target] of this.#targets) if (next.get(method) !== target) target.lifetime.abort();
    this.#targets = next;
  }

  get(method: string): Peer | undefined {
    return this.#targets.get(method);
  }
}

/** Preserve ranges, cache validators and content isolation. Neither credentials, redirects nor cookies
 * cross the boundary. Keep the path verbatim (in particular, a workspace's absolute file paths). */
export async function peerAsset(peer: Peer, request: Request, path: string, search: string): Promise<Response> {
  if (!/^\/(widgets|files|images)\/[A-Za-z0-9_-]{32}\//.test(path)) return new Response(null, { status: 404 });
  if (request.method !== "GET" && request.method !== "HEAD") return new Response(null, { status: 405 });
  const headers = new Headers({ "accept-encoding": "identity" });
  for (const header of ["range", "if-range", "if-none-match", "if-modified-since"]) {
    const value = request.headers.get(header);
    if (value !== null) headers.set(header, value);
  }
  try {
    const response = await fetch(peer.origin + path + search, {
      method: request.method,
      headers,
      redirect: "error",
      signal: AbortSignal.any([request.signal, peer.lifetime.signal]),
    });
    const output = new Headers();
    for (const header of [
      "content-type",
      "content-length",
      "content-range",
      "accept-ranges",
      "etag",
      "last-modified",
      "cache-control",
      "content-security-policy",
      "cross-origin-resource-policy",
      "x-content-type-options",
      "x-omfp-offline-module",
    ]) {
      const value = response.headers.get(header);
      if (value !== null) output.set(header, value);
    }
    return new Response(response.body, { status: response.status, headers: output });
  } catch {
    return new Response(null, { status: 502 });
  }
}

/** No pre-hello queue: clients must wait for the hello response. Both socket buffers have the same
 * high water mark as a local connection. Never pass through upstream error text or close reasons. */
export class PeerBridge {
  readonly #upstream: WebSocket;
  readonly #deadline: ReturnType<typeof setTimeout>;
  #ready = false;
  #closed = false;

  constructor(
    private readonly peer: Peer,
    private readonly socket: ServerWebSocket<SocketData>,
    private readonly limit: number,
    private readonly close: (code: number, reason: string) => void,
    id: string,
    params: { client: string; protocol: number; imageUrls: boolean; secretInput: boolean },
  ) {
    const upstream = new WebSocket(`${peer.origin.replace(/^http/, "ws")}/api/ws`);
    this.#upstream = upstream;
    this.#deadline = setTimeout(this.#lost, HELLO_TIMEOUT_MS);
    upstream.binaryType = "arraybuffer";
    upstream.onopen = () => {
      if (this.#closed) return;
      upstream.send(
        JSON.stringify({ type: "request", id, method: "system.hello", params: { ...params, token: peer.token } }),
      );
    };
    upstream.onmessage = ({ data }: MessageEvent<string | ArrayBuffer>) => {
      if (this.#closed) return;
      if (!this.#ready) {
        clearTimeout(this.#deadline);
        try {
          if (typeof data !== "string") throw new Error();
          const frame = decodeServerFrame(JSON.parse(data));
          if (!frame.ok || frame.value.type !== "response" || frame.value.id !== id) throw new Error();
          const response = frame.value;
          if (!response.ok) {
            const code = response.error.code === "version_mismatch" ? "version_mismatch" : "unauthorized";
            this.#write(
              JSON.stringify({ type: "response", id, ok: false, error: { code, message: "peer rejected hello" } }),
            );
            this.#lost();
            return;
          }
          const prefix = `/api/peers/${peer.method}`;
          const hello = decodeHelloResult(response.result);
          if (!hello.ok) throw new Error();
          const result = {
            ...hello.value,
            widgetBase: prefix + hello.value.widgetBase,
            fileBase: prefix + hello.value.fileBase,
          };
          this.#ready = true;
          this.#write(JSON.stringify({ type: "response", id, ok: true, result }));
        } catch {
          this.#lost();
        }
      } else this.#write(data);
    };
    upstream.onclose = this.#lost;
    upstream.onerror = this.#lost;
    peer.lifetime.signal.addEventListener("abort", this.#lost);
  }

  #lost = () => {
    if (!this.#closed) this.close(CLOSE_GOING_AWAY, "peer disconnected");
  };

  #write(frame: string | ArrayBuffer): void {
    if (this.socket.getBufferedAmount() > this.limit || this.socket.send(frame) === 0)
      this.close(CLOSE_TOO_SLOW, "client reads too slowly");
  }

  receive(message: string | Buffer): void {
    if (!this.#ready || this.#upstream.readyState !== WebSocket.OPEN) this.#lost();
    else if (this.#upstream.bufferedAmount > this.limit) this.close(CLOSE_TOO_SLOW, "peer reads too slowly");
    else this.#upstream.send(typeof message === "string" ? message : new Uint8Array(message));
  }

  dispose(): void {
    if (this.#closed) return;
    this.#closed = true;
    clearTimeout(this.#deadline);
    this.peer.lifetime.signal.removeEventListener("abort", this.#lost);
    this.#upstream.close();
  }
}
