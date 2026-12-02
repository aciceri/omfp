/**
 * Runs the workspace host (`src/hosts/workspace.ts`) through the real supervisor on a temporary workspace folder, and
 * records what it says: its starts, its exits and every `workspace.registry` notice, each awaited rather than slept
 * on.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  type Registry,
  type WorkspaceInit,
  WorkspaceMethods,
  WorkspaceNotices,
  type WorkspaceReady,
} from "../../src/contracts.ts";
import { RpcFailure } from "../../src/rpc.ts";
import { Host, type HostExit } from "../../src/supervisor.ts";

/** A queue of the values a hook produced, awaited one by one. */
export class Signals<T> {
  private readonly values: T[] = [];
  private readonly waiters: ((value: T) => void)[] = [];

  get pending(): number {
    return this.values.length;
  }

  push(value: T): void {
    const waiter = this.waiters.shift();
    if (waiter) waiter(value);
    else this.values.push(value);
  }

  next(): Promise<T> {
    const value = this.values.shift();
    if (value !== undefined) return Promise.resolve(value);
    const { promise, resolve } = Promise.withResolvers<T>();
    this.waiters.push(resolve);
    return promise;
  }
}

/** The registry as `name → origin`. */
export type Methods = Record<string, string>;

/** The latest registry the host sent, and a way to wait for one that satisfies a condition. */
export class RegistryLog {
  latest: Methods | undefined;
  private waiters: { check: (methods: Methods) => boolean; resolve: (methods: Methods) => void }[] = [];

  push(registry: Registry): void {
    const methods = Object.fromEntries(registry.methods.map(({ name, origin }) => [name, origin]));
    this.latest = methods;
    this.waiters = this.waiters.filter((waiter) => {
      if (!waiter.check(methods)) return true;
      waiter.resolve(methods);
      return false;
    });
  }

  /** Resolves with the first registry (the latest included) equal to `expected`. */
  until(expected: Methods): Promise<Methods> {
    const check = (methods: Methods) => Bun.deepEquals(methods, expected);
    if (this.latest && check(this.latest)) return Promise.resolve(this.latest);
    const { promise, resolve } = Promise.withResolvers<Methods>();
    this.waiters.push({ check, resolve });
    return promise;
  }
}

/** A workspace host on a temporary folder. */
export class Workspace {
  readonly root = mkdtempSync(join(tmpdir(), "omfp-workspace-host-"));
  readonly path = join(this.root, "workspace");
  readonly initFile = join(this.path, ".omfp", "init.ts");
  readonly userInit = join(this.root, "user", "init.ts");
  readonly starts = new Signals<WorkspaceReady>();
  readonly exits = new Signals<HostExit>();
  readonly registry = new RegistryLog();
  host: Host | undefined;

  constructor() {
    mkdirSync(this.path);
  }

  /** Writes `content` to `file`, creating its folder. */
  write(file: string, content: string): void {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }

  /** Starts the host and returns what its first `init` answered. */
  async start(options: { userInit?: boolean; deadlineMs?: number } = {}): Promise<WorkspaceReady> {
    const init: WorkspaceInit = {
      workspaceId: "ws-1",
      path: this.path,
      evalTimeoutMs: 200,
      ...(options.userInit ? { userInit: this.userInit } : {}),
    };
    const host = new Host(
      {
        name: "workspace/ws-1",
        entry: new URL("../../src/hosts/workspace.ts", import.meta.url),
        init,
        deadlineMs: options.deadlineMs ?? 2000,
        heartbeatMs: 100,
        maxRestarts: 3,
        restartWindowMs: 60_000,
      },
      {
        attach: (endpoint) =>
          endpoint.onNotice(WorkspaceNotices.registry, (payload) => this.registry.push(payload as Registry)),
        started: (value) => this.starts.push(value as WorkspaceReady),
        exited: (exit) => this.exits.push(exit),
      },
    );
    this.host = host;
    await host.start();
    return this.starts.next();
  }

  call(method: string, params: unknown = null): Promise<unknown> {
    return this.running().call(WorkspaceMethods.call, { method, params });
  }

  eval(code: string, name?: string, deadlineMs?: number): Promise<unknown> {
    return this.running().call(WorkspaceMethods.eval, name === undefined ? { code } : { code, name }, deadlineMs);
  }

  stop(): void {
    this.host?.stop();
    rmSync(this.root, { recursive: true, force: true });
  }

  private running(): Host {
    if (!this.host) throw new Error("the host was not started");
    return this.host;
  }
}

/** The failure `promise` rejects with. */
export async function rejection(promise: Promise<unknown>): Promise<RpcFailure> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof RpcFailure) return error;
    throw error;
  }
  throw new Error("expected a rejection");
}
