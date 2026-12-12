/**
 * The desktop's DevTools relay (`/api/cdp`): agents drive the web pages the desktop window shows in widgets (the kit's
 * `WebView`) over the Chrome DevTools Protocol, through the daemon, without a `--remote-debugging-port` on the desktop
 * (which would hand every local process omfp's own page and its token).
 *
 * - The desktop shell connects as the provider, `/api/cdp?role=shell`, and says the owner's token in its first frame
 *   (`{"token": …}`); the latest connected shell serves, an earlier one takes over again when it leaves. Whenever the
 *   serving shell changes, the clients are closed: their sessions live in the shell that served them, and they connect
 *   again to the one serving now.
 * - An agent's client (`@omfp/browser` with `connect: "desktop"`) connects with the relay's per-start key,
 *   `/api/cdp?key=<key>`, which the daemon hands its hosts as `OMFP_DESKTOP_CDP` (never the owner's token), and speaks
 *   CDP as to a browser endpoint. Its frames reach the shell as `{"client": n, "message": "<CDP frame>"}`, the shell's
 *   answers and events come back the same way; `{"client": n, "open": true}` and `{"client": n, "closed": true}` tell
 *   the shell a client came and went, `{"client": n, "close": true}` from the shell closes one.
 *
 * Browsers' pages never connect (a request with an `Origin` is refused): only processes on the daemon's machine do. A
 * shell waiting to say its token holds one of the daemon's permits of connections not yet authenticated, as `/api/ws`'s
 * do before `system.hello` (PRT-001, DMN-1236), and is closed when it has not said it within the same deadline.
 */

import type { ServerWebSocket } from "bun";
import { HELLO_TIMEOUT_MS } from "./connection.ts";
import { secret } from "./ids.ts";

/** The close code for a client while no desktop window is connected. */
const CLOSE_TRY_AGAIN = 1013;
/** The close code for a refused shell. */
const CLOSE_UNAUTHORIZED = 4401;

/**
 * What a relay socket is. A shell is `pending` while it holds its permit (until its token checked out or it closed),
 * `timer` its deadline.
 */
export type CdpSocketData =
  | { cdp: "shell"; authenticated: boolean; pending: boolean; timer?: ReturnType<typeof setTimeout> }
  | { cdp: "client"; client: number };

type Socket = ServerWebSocket<{ cdp?: CdpSocketData }>;

/** How the relay gives back a shell's permit, and how long a shell may take to say its token. */
export interface CdpRelayOptions {
  releasePermit?: () => void;
  tokenTimeoutMs?: number;
  bufferLimitBytes?: number;
}

export class CdpRelay {
  /** The agents' key, new at every start. */
  readonly key = secret();
  readonly #tokenMatches: (candidate: string) => boolean;
  readonly #releasePermit: () => void;
  readonly #tokenTimeoutMs: number;
  readonly #bufferLimitBytes: number;
  readonly #closing = new WeakSet<Socket>();
  /** The authenticated shells, latest last. */
  readonly #shells: Socket[] = [];
  readonly #clients = new Map<number, Socket>();
  #next = 0;

  constructor(tokenMatches: (candidate: string) => boolean, options: CdpRelayOptions = {}) {
    this.#tokenMatches = tokenMatches;
    this.#releasePermit = options.releasePermit ?? (() => {});
    this.#tokenTimeoutMs = options.tokenTimeoutMs ?? HELLO_TIMEOUT_MS;
    this.#bufferLimitBytes = options.bufferLimitBytes ?? 16 * 1024 * 1024;
  }

  /** What an upgrade request to `/api/cdp` connects as; `undefined` refuses it. */
  accept(url: URL, origin: string | null): CdpSocketData | undefined {
    if (origin !== null) return undefined;
    if (url.searchParams.get("role") === "shell") return { cdp: "shell", authenticated: false, pending: true };
    const key = url.searchParams.get("key");
    if (key === null || key !== this.key) return undefined;
    return { cdp: "client", client: ++this.#next };
  }

  open(socket: Socket): void {
    const data = socket.data.cdp;
    if (data?.cdp === "shell") {
      data.timer = setTimeout(() => socket.close(CLOSE_UNAUTHORIZED, "no token in time"), this.#tokenTimeoutMs);
      return;
    }
    if (data?.cdp !== "client") return;
    const shell = this.#shells.at(-1);
    if (shell === undefined) {
      socket.close(CLOSE_TRY_AGAIN, "no desktop window is connected to the daemon");
      return;
    }
    this.#clients.set(data.client, socket);
    this.#send(shell, JSON.stringify({ client: data.client, open: true }));
  }

  message(socket: Socket, message: string | Buffer): void {
    const data = socket.data.cdp;
    const text = typeof message === "string" ? message : message.toString("utf8");
    if (data?.cdp === "client") {
      this.#send(this.#shells.at(-1), JSON.stringify({ client: data.client, message: text }));
      return;
    }
    if (data?.cdp !== "shell") return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = undefined;
    }
    // Anything but an object is no frame: a shell not authenticated yet is refused for it, as for a wrong token.
    const frame = typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : undefined;
    if (!data.authenticated) {
      this.#settle(data);
      if (typeof frame?.token !== "string" || !this.#tokenMatches(frame.token)) {
        socket.close(CLOSE_UNAUTHORIZED, "invalid token");
        return;
      }
      data.authenticated = true;
      const former = this.#shells.at(-1);
      this.#shells.push(socket);
      this.#dropClients("another desktop window took over", former);
      return;
    }
    const client = typeof frame?.client === "number" ? this.#clients.get(frame.client) : undefined;
    if (client === undefined) return;
    if (frame?.close === true) client.close(1000, "closed by the desktop");
    else if (typeof frame?.message === "string") this.#send(client, frame.message);
  }

  close(socket: Socket): void {
    const data = socket.data.cdp;
    if (data?.cdp === "client") {
      if (this.#clients.delete(data.client)) {
        this.#send(this.#shells.at(-1), JSON.stringify({ client: data.client, closed: true }));
      }
      return;
    }
    if (data?.cdp === "shell") this.#settle(data);
    const at = this.#shells.indexOf(socket);
    if (at < 0) return;
    const serving = at === this.#shells.length - 1;
    this.#shells.splice(at, 1);
    // The clients of the shell that left lose their pages: they connect again to whichever serves now.
    if (serving) this.#dropClients("the desktop window left");
  }

  /** Gives back a shell's permit and ends its deadline, once. */
  /** Bound both relay directions independently of Bun's shared WebSocket limit (DMN-1236). */
  #send(socket: Socket | undefined, text: string): void {
    if (socket === undefined || this.#closing.has(socket)) return;
    if (socket.getBufferedAmount() > this.#bufferLimitBytes || socket.send(text) === 0) {
      this.#closing.add(socket);
      socket.close(CLOSE_TRY_AGAIN, "the relay peer reads too slowly");
    }
  }

  #settle(data: Extract<CdpSocketData, { cdp: "shell" }>): void {
    clearTimeout(data.timer);
    if (!data.pending) return;
    data.pending = false;
    this.#releasePermit();
  }

  /**
   * Closes every client, which then connects again to the shell serving now; `former`, the shell that served them and
   * stays connected, hears each one closed (it lets go of their pages).
   */
  #dropClients(reason: string, former?: Socket): void {
    for (const [number, client] of this.#clients) {
      this.#send(former, JSON.stringify({ client: number, closed: true }));
      client.close(CLOSE_TRY_AGAIN, reason);
    }
    this.#clients.clear();
  }
}
