/**
 * Runs the workspace host (`src/hosts/workspace.ts`) through the real supervisor on a temporary workspace folder (its
 * cache folder too), and records what it says: its starts, its exits, every `workspace.registry` notice and the job
 * notices, each awaited rather than slept on.
 */

import { afterEach } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  type JobEnded,
  type JobOutput,
  type JobRun,
  type JobStop,
  type KernelCall,
  KernelMethodsForHosts,
  type Registry,
  type ToolCall,
  type ToolCancel,
  type ToolCatalog,
  type ToolDecision,
  type ToolRun,
  type ToolUpdate,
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

/** The latest registry the host sent, and ways to wait for one that satisfies a condition. */
export class RegistryLog {
  latest: Methods | undefined;
  full: Registry | undefined;
  private waiters: { check: (registry: Registry) => boolean; resolve: (registry: Registry) => void }[] = [];

  push(registry: Registry): void {
    this.full = registry;
    this.latest = methodsOf(registry);
    this.waiters = this.waiters.filter((waiter) => {
      if (!waiter.check(registry)) return true;
      waiter.resolve(registry);
      return false;
    });
  }

  /** Resolves with the first registry (the latest included) whose methods are `expected`. */
  async until(expected: Methods): Promise<Methods> {
    return methodsOf(await this.when((registry) => Bun.deepEquals(methodsOf(registry), expected)));
  }

  /** Resolves with the first registry (the latest included) that satisfies `check`. */
  when(check: (registry: Registry) => boolean): Promise<Registry> {
    if (this.full && check(this.full)) return Promise.resolve(this.full);
    const { promise, resolve } = Promise.withResolvers<Registry>();
    this.waiters.push({ check, resolve });
    return promise;
  }
}

function methodsOf(registry: Registry): Methods {
  return Object.fromEntries(registry.methods.map(({ name, origin }) => [name, origin]));
}

/** One `kernel.call` of the host, as the test answers it. */
export interface KernelCallFromHost extends KernelCall {
  answer(result: unknown): void;
  fail(code: string, message: string): void;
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
  /** The job notices, in order. */
  readonly jobs = new Signals<{ output: JobOutput } | { ended: JobEnded }>();
  /** The agent tools' partial results, in order. */
  readonly toolUpdates = new Signals<ToolUpdate>();
  /** The host's `kernel.call`s (`ctx.call`), each waiting for the test to answer it. */
  readonly kernelCalls = new Signals<KernelCallFromHost>();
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
  async start(options: { userInit?: boolean; deadlineMs?: number; webDir?: string } = {}): Promise<WorkspaceReady> {
    const init: WorkspaceInit = {
      workspaceId: "ws-1",
      path: this.path,
      cacheDir: join(this.root, "cache"),
      pluginsDir: join(this.root, "plugins"),
      evalTimeoutMs: 200,
      ...(options.webDir && { webDir: options.webDir }),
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
        attach: (endpoint) => {
          endpoint.onNotice(WorkspaceNotices.registry, (payload) => this.registry.push(payload as Registry));
          endpoint.onNotice(WorkspaceNotices.jobOutput, (payload) => this.jobs.push({ output: payload as JobOutput }));
          endpoint.onNotice(WorkspaceNotices.jobEnded, (payload) => this.jobs.push({ ended: payload as JobEnded }));
          endpoint.onNotice(WorkspaceNotices.toolUpdate, (payload) => this.toolUpdates.push(payload as ToolUpdate));
          endpoint.handle(KernelMethodsForHosts.call, (params) => {
            const { promise, resolve, reject } = Promise.withResolvers<unknown>();
            this.kernelCalls.push({
              ...(params as KernelCall),
              answer: resolve,
              fail: (code, message) => reject(new RpcFailure(code, message)),
            });
            return promise;
          });
        },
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

  async reload(): Promise<WorkspaceReady> {
    return (await this.running().call(WorkspaceMethods.reload, null)) as WorkspaceReady;
  }

  async toolBefore(tool: string, args: unknown): Promise<ToolDecision> {
    const call: ToolCall = { threadId: "t-1", tool, args };
    return (await this.running().call(WorkspaceMethods.toolBefore, call)) as ToolDecision;
  }

  jobRun(name: string, runId: string): Promise<unknown> {
    return this.running().call(WorkspaceMethods.jobRun, { name, runId } satisfies JobRun);
  }

  jobStop(runId: string): Promise<unknown> {
    return this.running().call(WorkspaceMethods.jobStop, { runId } satisfies JobStop);
  }

  async stage(name: string, code: string, activation: string) {
    const reply = await this.running().call(WorkspaceMethods.prepare, { name, code, activation });
    if (typeof reply !== "object" || !reply || !("id" in reply) || typeof reply.id !== "string")
      throw new Error("Missing staged proposal");
    return reply.id;
  }

  async activate(id: string) {
    const reply = await this.running().call(WorkspaceMethods.activate, id);
    if (typeof reply !== "object" || !reply || !("activation" in reply) || typeof reply.activation !== "string")
      throw new Error("Missing activation");
    return { activation: reply.activation };
  }

  async toolCatalog(): Promise<ToolCatalog> {
    return (await this.running().call(WorkspaceMethods.toolCatalog, null)) as ToolCatalog;
  }

  toolRun(run: ToolRun): Promise<unknown> {
    return this.running().call(WorkspaceMethods.toolRun, run);
  }

  toolCancel(runId: string): Promise<unknown> {
    return this.running().call(WorkspaceMethods.toolCancel, { runId } satisfies ToolCancel);
  }

  toolReadOnly(tool: string, args: unknown): Promise<unknown> {
    return this.running().call(WorkspaceMethods.toolReadOnly, { threadId: "t-1", tool, args } satisfies ToolCall);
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

/** A factory of workspaces, each stopped (and its folder removed) after its test. */
export function useWorkspaces(): () => Workspace {
  const created: Workspace[] = [];
  afterEach(() => {
    for (const workspace of created.splice(0)) workspace.stop();
  });
  return () => {
    const workspace = new Workspace();
    created.push(workspace);
    return workspace;
  };
}
