// The desktop's side of the daemon's DevTools relay (`shell/cdp.ts`) against a stand-in daemon endpoint and a stand-in
// widget page, without Electron: sessions on a page's debugger, and the debugger letting go by itself.
import { afterAll, expect, mock, test } from "bun:test";
import { EventEmitter } from "node:events";
import type { ServerWebSocket } from "bun";

/** A widget page's debugger as Electron has it: attached once, its events, `detach` when it lets go by itself. */
class Debugger extends EventEmitter {
  attached = false;
  isAttached(): boolean {
    return this.attached;
  }
  attach(): void {
    this.attached = true;
  }
  detach(): void {
    this.attached = false;
  }
  /** The commands it was sent. */
  readonly sent: string[] = [];
  sendCommand(method: string): Promise<unknown> {
    this.sent.push(method);
    return Promise.resolve({});
  }
}

const page = {
  id: 5,
  debugger: new Debugger(),
  getTitle: () => "Page",
  getURL: () => "https://a.test/",
  isDestroyed: () => false,
};
// The relay asks the window module for the pages of its daemon; that module needs Electron, so the relay is imported
// once the stand-in is in place.
mock.module("../../src/shell/web-views.ts", () => ({ pagesOf: () => [page] }));
const { serveRelay } = await import("../../src/shell/cdp.ts");

/** The stand-in daemon: the frames the shell sent it, awaited one by one. */
const received: Record<string, unknown>[] = [];
const waiting = new Set<() => void>();
let shell: ServerWebSocket<undefined> | undefined;
const connected = Promise.withResolvers<void>();
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: (request, server) => (server.upgrade(request) ? undefined : new Response("no", { status: 400 })),
  websocket: {
    open(socket) {
      shell = socket;
      connected.resolve();
    },
    message(_socket, text) {
      received.push(JSON.parse(String(text)) as Record<string, unknown>);
      for (const wake of waiting) wake();
    },
  },
});
const stop = serveRelay(`http://127.0.0.1:${server.port}/`, "owner");
afterAll(() => {
  stop();
  server.stop(true);
});

/** The first frame from the shell that `match` accepts, received already or awaited; it is taken. */
async function next(match: (frame: Record<string, unknown>) => boolean): Promise<Record<string, unknown>> {
  for (;;) {
    const at = received.findIndex(match);
    if (at >= 0) return received.splice(at, 1)[0] ?? {};
    const { promise, resolve } = Promise.withResolvers<void>();
    waiting.add(resolve);
    await promise;
    waiting.delete(resolve);
  }
}

/** A CDP frame of `client` to the shell, and its answer. */
async function call(
  client: number,
  id: number,
  method: string,
  params: object = {},
  sessionId?: string,
): Promise<Record<string, unknown>> {
  shell?.send(JSON.stringify({ client, message: JSON.stringify({ id, method, params, sessionId }) }));
  const frame = await next((candidate) => {
    const message = typeof candidate.message === "string" ? JSON.parse(candidate.message) : undefined;
    return message?.id === id;
  });
  return JSON.parse(String(frame.message)) as Record<string, unknown>;
}

// spec: DMN-1231
test("a session whose debugger let go by itself is gone, and the page's debugger goes with the last session", async () => {
  await connected.promise;
  expect(await next((frame) => "token" in frame)).toEqual({ token: "owner" });
  shell?.send(JSON.stringify({ client: 1, open: true }));
  const first = await call(1, 1, "Target.attachToTarget", { targetId: "5", flatten: true });
  expect(page.debugger.attached).toBe(true);
  // In a session the targets are still the relay's: the page's own debugger, which sees every page of the process,
  // never gets a target command.
  const session = String(Reflect.get(first.result as object, "sessionId"));
  for (const [id, method] of [
    [10, "Target.getTargets"],
    [11, "Target.attachToTarget"],
    [12, "Browser.close"],
  ] as const) {
    expect(await call(1, id, method, {}, session)).toMatchObject({
      error: { message: expect.stringContaining(method) },
    });
  }
  expect(await call(1, 13, "Runtime.evaluate", { expression: "1" }, session)).toMatchObject({ result: {} });
  expect(page.debugger.sent).toEqual(["Runtime.evaluate"]);
  // Something else took the page's debugger: the agent hears its session end.
  page.debugger.attached = false;
  page.debugger.emit("detach");
  const detached = await next((frame) => String(frame.message).includes("Target.detachedFromTarget"));
  expect(JSON.parse(String(detached.message)).params.sessionId).toBe(Reflect.get(first.result as object, "sessionId"));
  // Attached again, then the agent leaves: no session holds the debugger any more.
  await call(1, 2, "Target.attachToTarget", { targetId: "5", flatten: true });
  expect(page.debugger.attached).toBe(true);
  shell?.send(JSON.stringify({ client: 1, closed: true }));
  // Ordered after the close on the same socket: once it answers, the close was handled.
  shell?.send(JSON.stringify({ client: 3, open: true }));
  await call(3, 4, "Browser.getVersion");
  expect(page.debugger.attached).toBe(false);
  expect(page.debugger.listenerCount("message")).toBe(0);
  expect(page.debugger.listenerCount("detach")).toBe(0);
});
