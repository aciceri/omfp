/**
 * Helpers of the kernel tests: a daemon on port 0 in a temporary directory with two workspaces and the fake hosts, the
 * protocol client (`@omfp/client`) pointed at it, a raw WebSocket for what the client hides (close codes, positions,
 * methods outside its table), and waits that resolve on the awaited frame or model change, failing after a guard
 * timeout instead of sleeping.
 */

import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Position, PROTOCOL_VERSION, type ServerFrame } from "@omfp/protocol";
import { type Client, connect, type ModelView, systemTimer, webSocketConnector } from "../../../client/src/index.ts";
import { type Daemon, type DaemonOptions, startDaemon } from "../../src/index.ts";

/** How long a wait may take before the test fails. */
export const WAIT_MS = 5_000;

const FAKE_THREAD_HOST = new URL("../fixtures/fake-thread-host.ts", import.meta.url);
const FAKE_WORKSPACE_HOST = new URL("../fixtures/fake-workspace-host.ts", import.meta.url);

/** The filesystem fixture for a kernel test. */
export interface TestDaemonPaths {
  /** The temporary directory holding everything. */
  dir: string;
  dataDir: string;
  /** The workspace folders `alpha` and `beta`, resolved. */
  workspaces: string[];
}

/** A daemon of one test with its temporary directory. */
export interface TestDaemon extends TestDaemonPaths {
  daemon: Daemon;
  stop(): Promise<void>;
}

/** Creates the default workspace fixture without launching a daemon. */
export function testDaemonPaths(): TestDaemonPaths {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "omfp-kernel-")));
  const workspaces = [join(dir, "alpha"), join(dir, "beta")];
  for (const workspace of workspaces) mkdirSync(join(workspace, ".hidden"), { recursive: true });
  mkdirSync(join(dir, "alpha", "src"));
  mkdirSync(join(dir, "outside"));
  symlinkSync(join(dir, "outside"), join(dir, "alpha", "linked"));
  return { dir, dataDir: join(dir, "data"), workspaces };
}

/** Starts a daemon with fake hosts, with fresh paths by default or on an existing fixture. */
export async function testDaemon(
  overrides: Partial<DaemonOptions> = {},
  { dir, dataDir, workspaces }: TestDaemonPaths = testDaemonPaths(),
): Promise<TestDaemon> {
  const daemon = await startDaemon({
    dataDir,
    workspaces,
    model: { provider: "fake", id: "fake" },
    threadHost: FAKE_THREAD_HOST,
    workspaceHost: FAKE_WORKSPACE_HOST,
    timing: { deadlineMs: 2_000, heartbeatMs: 500, maxRestarts: 3, restartWindowMs: 60_000 },
    ...overrides,
  });
  return {
    daemon,
    dir,
    dataDir,
    workspaces,
    async stop() {
      await daemon.stop();
    },
  };
}

/** Removes a test daemon's directory, after stopping it. */
export function removeDir(test: TestDaemon): void {
  rmSync(test.dir, { recursive: true, force: true });
}

/**
 * `work`, or a failure naming `what` after `ms` ({@link WAIT_MS} by default): a guard against a hung daemon, never a
 * wait.
 */
export async function within<T>(
  what: string,
  work: Promise<T>,
  state: () => string = () => "",
  ms = WAIT_MS,
): Promise<T> {
  const { promise: timeout, reject } = Promise.withResolvers<never>();
  const cancel = systemTimer.schedule(ms, () => reject(new Error(`timed out waiting for ${what} ${state()}`)));
  try {
    return await Promise.race([work, timeout]);
  } finally {
    cancel();
  }
}

/** A protocol client of `daemon`. */
export function client(daemon: Daemon, options: { token?: string; name?: string } = {}): Client {
  return connect({
    connector: webSocketConnector(daemon.url),
    token: options.token ?? daemon.token,
    client: options.name ?? "kernel-test",
    backoff: { initialMs: 20, maxMs: 200 },
  });
}

/** Waits until `check` holds for the client's model, failing after `ms` ({@link WAIT_MS} by default). */
export async function until(
  client: Client,
  what: string,
  check: (model: ModelView) => boolean,
  ms = WAIT_MS,
): Promise<void> {
  const changes = client.changes();
  const holds = async () => {
    while (!check(client.model)) await changes.next();
  };
  await within(what, holds(), () => JSON.stringify(client.model.connection), ms);
}

/** A raw protocol socket: every frame it received, in order. */
export class RawSocket {
  readonly frames: ServerFrame[] = [];
  /** Resolves with the close code and reason. */
  readonly closed: Promise<{ code: number; reason: string }>;
  readonly #socket: WebSocket;
  readonly #waiters = new Set<() => void>();
  #nextId = 1;

  private constructor(socket: WebSocket) {
    this.#socket = socket;
    socket.onmessage = (event: MessageEvent<unknown>) => {
      if (typeof event.data !== "string") return;
      this.frames.push(JSON.parse(event.data) as ServerFrame);
      for (const wake of this.#waiters) wake();
    };
    const { promise, resolve } = Promise.withResolvers<{ code: number; reason: string }>();
    this.closed = promise;
    socket.onclose = (event) => {
      resolve({ code: event.code, reason: event.reason });
      for (const wake of this.#waiters) wake();
    };
  }

  /** Opens a socket to `url`; rejects when it closes before opening. */
  static open(url: string, headers: Record<string, string> = {}): Promise<RawSocket> {
    // Bun's WebSocket takes request headers, so a test can send a browser's `Origin`.
    const socket = new WebSocket(url, { headers } as unknown as string[]);
    const { promise, resolve, reject } = Promise.withResolvers<RawSocket>();
    socket.onopen = () => resolve(new RawSocket(socket));
    socket.onclose = (event) => reject(new Error(`closed before opening: ${event.code}`));
    return within(`${url} to open`, promise);
  }

  /** Opens a socket and completes `system.hello`. */
  static async ready(daemon: Daemon, extra: Record<string, unknown> = {}): Promise<RawSocket> {
    const socket = await RawSocket.open(daemon.url);
    const hello = await socket.request("system.hello", {
      token: daemon.token,
      protocol: PROTOCOL_VERSION,
      client: "raw",
      ...extra,
    });
    if (!hello.ok) throw new Error(`hello failed: ${hello.error.message}`);
    return socket;
  }

  send(frame: unknown): void {
    this.#socket.send(JSON.stringify(frame));
  }

  /** Sends a request and waits for its response. */
  async request(method: string, params: unknown): Promise<Extract<ServerFrame, { type: "response" }>> {
    const id = `r${this.#nextId++}`;
    this.send({ type: "request", id, method, params });
    const answers = (frame: ServerFrame): frame is Extract<ServerFrame, { type: "response" }> =>
      frame.type === "response" && frame.id === id;
    return this.next(`the response to ${method}`, answers);
  }

  /** The first received frame matching `match`, received already or awaited. */
  async next<F extends ServerFrame>(what: string, match: (frame: ServerFrame) => frame is F): Promise<F>;
  async next(what: string, match: (frame: ServerFrame) => boolean): Promise<ServerFrame>;
  async next(what: string, match: (frame: ServerFrame) => boolean): Promise<ServerFrame> {
    const found = async () => {
      for (;;) {
        const frame = this.frames.find(match);
        if (frame !== undefined) return frame;
        const { promise, resolve } = Promise.withResolvers<void>();
        this.#waiters.add(resolve);
        await promise;
        this.#waiters.delete(resolve);
      }
    };
    return within(what, found(), () => JSON.stringify(this.frames));
  }

  close(): void {
    this.#socket.close(1000);
  }
}

/** The result of a successful response; throws with the error of a failed one. */
export function resultOf(response: Extract<ServerFrame, { type: "response" }>): unknown {
  if (!response.ok) throw new Error(`${response.error.code}: ${response.error.message}`);
  return response.result;
}

/** The position a `subscribe` snapshot result starts at. */
export function snapshotPosition(result: unknown): Position {
  if (
    typeof result === "object" &&
    result !== null &&
    "mode" in result &&
    result.mode === "snapshot" &&
    "epoch" in result &&
    typeof result.epoch === "string" &&
    "seq" in result &&
    typeof result.seq === "number"
  ) {
    return { epoch: result.epoch, seq: result.seq };
  }
  throw new Error(`not a snapshot: ${JSON.stringify(result)}`);
}
