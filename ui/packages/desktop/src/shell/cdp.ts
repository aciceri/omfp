/**
 * The desktop's side of the daemon's DevTools relay (`ui/packages/daemon/src/kernel/cdp-relay.ts`): agents drive the
 * widget pages the windows show, over CDP, through the daemon's authenticated WebSocket, never a
 * `--remote-debugging-port`. The shell answers each relayed client as a browser endpoint would, for what
 * `@omfp/browser` needs: `Target.getTargets` lists the widget pages, `Target.attachToTarget` (flat sessions) attaches
 * `webContents.debugger` to one and relays its commands and events, `Target.detachFromTarget` lets go of it. It opens
 * and closes no page: `Target.createTarget` and `Target.closeTarget` fail.
 */

import type { WebContents } from "electron";
import { pagesOf } from "./web-views.ts";

/** How often a lost relay connection is tried again while the windows are open. */
const RECONNECT_MS = 2_000;

type CdpFrame = { id?: number; method?: string; params?: Record<string, unknown>; sessionId?: string };

/** One relayed client: its sessions by id, on the widget pages of the windows of the relay's daemon only. */
class Client {
  readonly sessions = new Map<string, Attached>();
  readonly #send: (frame: unknown) => void;
  readonly #origin: string;

  /** `origin`: the daemon's, whose windows' pages the client may drive. */
  constructor(origin: string, send: (frame: unknown) => void) {
    this.#origin = origin;
    this.#send = send;
  }

  send(frame: unknown): void {
    this.#send(frame);
  }

  async handle(frame: CdpFrame): Promise<void> {
    const { id, method = "", params = {}, sessionId } = frame;
    const answer = (result: unknown) => this.send({ id, result, ...(sessionId === undefined ? {} : { sessionId }) });
    const fail = (message: string) =>
      this.send({ id, error: { code: -32000, message }, ...(sessionId === undefined ? {} : { sessionId }) });
    try {
      if (sessionId !== undefined) {
        const session = this.sessions.get(sessionId);
        if (session === undefined) return fail(`no session ${sessionId}`);
        // A page's own debugger would see every target of the process (other daemons' pages, omfp's own): targets are
        // the relay's alone to list and attach.
        if (method.startsWith("Target.") || method.startsWith("Browser.")) {
          return fail(`${method} is not available in a session of the desktop's relay`);
        }
        return answer(await session.contents.debugger.sendCommand(method, params));
      }
      switch (method) {
        case "Browser.getVersion":
          return answer({ protocolVersion: "1.3", product: "omfp desktop", userAgent: "", jsVersion: "" });
        case "Target.setDiscoverTargets":
        case "Target.setAutoAttach":
          return answer({});
        case "Target.getTargets":
          return answer({ targetInfos: pagesOf(this.#origin).map(targetInfo) });
        case "Target.attachToTarget": {
          const contents = pagesOf(this.#origin).find((page) => String(page.id) === params.targetId);
          if (contents === undefined) return fail(`no widget page ${String(params.targetId)}`);
          return answer({ sessionId: this.attach(contents) });
        }
        case "Target.detachFromTarget":
          this.detach(String(params.sessionId));
          return answer({});
        case "Target.createTarget":
        case "Target.closeTarget":
          return fail("the desktop opens and closes no page: drive the pages its widgets show (Target.getTargets)");
        default:
          return fail(`${method} is not available on the desktop's relay`);
      }
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error));
    }
  }

  attach(contents: WebContents): string {
    const sessionId = `${contents.id}-${Math.random().toString(36).slice(2, 10)}`;
    const session = new Attached(this, sessionId, contents);
    this.sessions.set(sessionId, session);
    return sessionId;
  }

  detach(sessionId: string): void {
    this.sessions.get(sessionId)?.end();
    this.sessions.delete(sessionId);
  }

  close(): void {
    for (const id of [...this.sessions.keys()]) this.detach(id);
  }
}

/** Debugger users of each page: a page's debugger is attached once, while any session uses it. */
const users = new Map<number, Set<Attached>>();

/** One flat session on a widget page. */
class Attached {
  readonly contents: WebContents;
  readonly #message: (event: Electron.Event, method: string, params: unknown) => void;
  readonly #detached: () => void;

  constructor(client: Client, sessionId: string, contents: WebContents) {
    this.contents = contents;
    const using = users.get(contents.id) ?? new Set();
    users.set(contents.id, using);
    if (!contents.debugger.isAttached()) contents.debugger.attach("1.3");
    using.add(this);
    this.#message = (_event, method, params) => client.send({ method, params, sessionId });
    // The debugger let go by itself (the page went, another debugger took it): the session ends as `detach` ends it.
    this.#detached = () => {
      this.end();
      client.sessions.delete(sessionId);
      client.send({ method: "Target.detachedFromTarget", params: { sessionId, targetId: String(contents.id) } });
    };
    contents.debugger.on("message", this.#message);
    contents.debugger.on("detach", this.#detached);
  }

  end(): void {
    this.contents.debugger.off("message", this.#message);
    this.contents.debugger.off("detach", this.#detached);
    const using = users.get(this.contents.id);
    using?.delete(this);
    if (using?.size === 0) {
      users.delete(this.contents.id);
      if (!this.contents.isDestroyed() && this.contents.debugger.isAttached()) this.contents.debugger.detach();
    }
  }
}

function targetInfo(contents: WebContents) {
  return {
    targetId: String(contents.id),
    type: "page",
    title: contents.getTitle(),
    url: contents.getURL(),
    attached: contents.debugger.isAttached(),
    canAccessOpener: false,
    browserContextId: "omfp",
  };
}

/**
 * Serves the relay of the daemon at `base` (`http://host:port/`) with `token` until the returned function stops it:
 * its clients see the widget pages of the windows on that daemon, never another's.
 */
export function serveRelay(base: string, token: string): () => void {
  const origin = new URL(base).origin;
  let stopped = false;
  let socket: WebSocket | undefined;
  const connect = () => {
    if (stopped) return;
    const url = new URL("api/cdp?role=shell", base.replace(/^http/, "ws"));
    const current = new WebSocket(url);
    socket = current;
    const clients = new Map<number, Client>();
    current.addEventListener("open", () => current.send(JSON.stringify({ token })));
    current.addEventListener("message", (event) => {
      let frame: { client?: number; open?: boolean; closed?: boolean; message?: string };
      try {
        frame = JSON.parse(String(event.data));
      } catch {
        return;
      }
      const number = frame.client;
      if (typeof number !== "number") return;
      if (frame.open === true) {
        clients.set(
          number,
          new Client(origin, (reply) =>
            current.send(JSON.stringify({ client: number, message: JSON.stringify(reply) })),
          ),
        );
      } else if (frame.closed === true) {
        clients.get(number)?.close();
        clients.delete(number);
      } else if (typeof frame.message === "string") {
        try {
          void clients.get(number)?.handle(JSON.parse(frame.message) as CdpFrame);
        } catch {
          // A message that is no JSON is no CDP frame: dropped, as the browser would.
        }
      }
    });
    current.addEventListener("close", () => {
      for (const client of clients.values()) client.close();
      clients.clear();
      if (!stopped) setTimeout(connect, RECONNECT_MS);
    });
  };
  connect();
  return () => {
    stopped = true;
    socket?.close();
  };
}
