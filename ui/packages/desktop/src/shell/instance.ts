/**
 * One process per data directory (UI-225, D-16): the first `omfp desktop` of a data directory holds Electron's
 * single-instance lock of its web storage and shows every window of it; a later one hands its window over and waits
 * there until it closes, printing what the first one tells it (opened, the smoke state, the exit status) over a unix
 * socket of its own, whose path travels with the request. Its window closes when it stops.
 */

import { randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import { connect as connectSocket, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { app } from "electron";
import { note } from "../daemon.ts";

/** How long a later `omfp desktop` waits for the first one to open its window. */
const CLAIM_TIMEOUT_MS = 30_000;
export const PROTOCOL = 1;

/** The window a launch asks for. */
export interface WindowSpec {
  url: string;
  /** The daemon its new windows open on (UI-047), when it shows one. */
  daemon?: { base: string; token: string | undefined; local: boolean } | undefined;
}

/** What a smoke window waits for (TST-033): `OMFP_SMOKE_SCHEME`, `OMFP_SMOKE_WAIT`. */
export interface SmokeWait {
  scheme?: string | undefined;
  wait?: string | undefined;
}

export interface Request {
  protocol: number;
  version: string;
  window: WindowSpec;
  smoke?: SmokeWait | undefined;
  /** The unix socket of the launch waiting for its window. */
  reply: string;
}

/** What the process showing the window says to the launch waiting for it. */
export type Reply =
  | { kind: "opened"; pid: number }
  | { kind: "refused"; reason: string }
  | { kind: "ready"; state: string }
  | { kind: "closed"; code: number };

/** The launch waiting for a window: what it hears, and when it is gone. */
export interface Client {
  send(reply: Reply): void;
  onGone(listener: () => void): void;
}

/**
 * Claims the data directory's windows: `"primary"` when this process shows them (it then hears later launches with
 * `onRequest`), else hands `request` to the process that does, waits for its window to close and resolves with the
 * exit status.
 */
export async function claim(
  request: Omit<Request, "reply">,
  dataDir: string,
  onRequest: (request: Request, client: Client) => void,
): Promise<"primary" | number> {
  const path = join(tmpdir(), `omfp-desktop-${process.pid}-${randomBytes(4).toString("hex")}.sock`);
  const server = createServer();
  const connected = Promise.withResolvers<Socket>();
  server.once("connection", connected.resolve);
  const listening = Promise.withResolvers<void>();
  server.listen(path, () => listening.resolve());
  await listening.promise;
  if (app.requestSingleInstanceLock({ ...request, reply: path })) {
    server.close();
    rmSync(path, { force: true });
    app.on("second-instance", (_event, _argv, _cwd, data) => {
      const asked = data as Request | undefined;
      if (asked?.protocol !== PROTOCOL || typeof asked.reply !== "string") return;
      onRequest(asked, client(asked.reply));
    });
    return "primary";
  }
  try {
    const timer = setTimeout(
      () =>
        connected.reject(
          new Error(`the omfp desktop process of ${dataDir} did not answer in ${CLAIM_TIMEOUT_MS / 1000} s`),
        ),
      CLAIM_TIMEOUT_MS,
    );
    const socket = await connected.promise;
    clearTimeout(timer);
    return await follow(socket, dataDir);
  } finally {
    server.close();
    rmSync(path, { force: true });
  }
}

/** Reads the replies of the process showing the window until it closes; resolves with the exit status. */
async function follow(socket: Socket, dataDir: string): Promise<number> {
  const done = Promise.withResolvers<number>();
  let buffer = "";
  socket.setEncoding("utf8");
  socket.on("data", (chunk: string) => {
    buffer += chunk;
    for (let newline = buffer.indexOf("\n"); newline >= 0; newline = buffer.indexOf("\n")) {
      const reply = JSON.parse(buffer.slice(0, newline)) as Reply;
      buffer = buffer.slice(newline + 1);
      if (reply.kind === "opened") {
        note(`omfp desktop: the window opened in the omfp desktop process of ${dataDir} (pid ${reply.pid})`);
      } else if (reply.kind === "ready") {
        process.stdout.write(`OMFP_SMOKE_READY ${reply.state}\n`);
      } else if (reply.kind === "refused") {
        note(`omfp desktop: ${reply.reason}`);
        done.resolve(1);
      } else {
        done.resolve(reply.code);
      }
    }
  });
  socket.on("close", () => done.resolve(1));
  return done.promise;
}

/** The process showing the window's side of a waiting launch at `path`. */
function client(path: string): Client {
  const socket = connectSocket(path);
  const gone = new Set<() => void>();
  socket.on("error", () => socket.destroy());
  socket.on("close", () => {
    for (const listener of gone) listener();
    gone.clear();
  });
  return {
    send: (reply) => {
      if (socket.destroyed) return;
      socket.write(`${JSON.stringify(reply)}\n`);
      if (reply.kind === "closed" || reply.kind === "refused") socket.end();
    },
    onGone: (listener) => gone.add(listener),
  };
}
