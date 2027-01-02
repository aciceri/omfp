/**
 * The kernel's side of the user host (DMN-1272, `hosts/user.ts`): one supervised host loading the user's init file
 * alone, started with the workspace hosts and stopped with them. Its last `workspace.registry` notice is kept (empty
 * while the host is down, or without a user init file) and heard by `onChange` listeners: the settings feature makes
 * the daemon-wide settings and keymap of it. Windows call the methods it defines (`call`, `user.call`); its calls to
 * the kernel (`KernelMethodsForHosts`) go to the handlers `hosts.handle` registered, with the user as origin.
 */

import { join } from "node:path";
import {
  KernelMethodsForHosts,
  type MethodCall,
  type MethodCaller,
  type Registry,
  type UserInit,
  WorkspaceMethods,
  WorkspaceNotices,
  type WorkspaceReady,
} from "../contracts.ts";
import { RpcFailure } from "../rpc.ts";
import { Host } from "../supervisor.ts";
import type { TelemetryHub } from "../telemetry/hosts.ts";
import type { HostHandlers, UserHost } from "./context.ts";
import { hostFailure } from "./errors.ts";
import { Peers, parsePeers } from "./peers.ts";
import { EMPTY_REGISTRY, type HostTiming, parseRegistry } from "./workspaces.ts";

/** How the user host runs. */
export interface UserHosting {
  entry: URL | string;
  timing: HostTiming;
  /** The daemon's data directory: the host's cache is `<dataDir>/cache/user`, its plugins' data `<dataDir>/plugins`. */
  dataDir: string;
  /** What answers the host's calls to the kernel. */
  handlers: HostHandlers;
  log(line: string): void;
  /** Called after each completed load, even if an unchanged registry needed no notice. */
  loaded(registry: Registry): void;
  /** The kernel's telemetry, handed to the host. */
  telemetry: TelemetryHub;
}

/** The user host of a kernel; without a user init file, nothing runs and the registry stays empty. */
export class UserHostRuntime implements UserHost {
  readonly #host: Host | undefined;
  readonly peers = new Peers();
  #registry: Registry = EMPTY_REGISTRY;
  #methods = new Set<string>();
  readonly #listeners = new Set<(registry: Registry) => void>();
  readonly #exited = new Set<() => void>();
  /** The kernel stopped it: nothing starts it again. */
  #stopped = false;

  readonly #loaded: UserHosting["loaded"];

  constructor(file: string | undefined, { entry, timing, dataDir, handlers, log, telemetry, loaded }: UserHosting) {
    this.#loaded = loaded;
    if (file === undefined) return;
    const init: UserInit = {
      userInit: file,
      agentDir: join(dataDir, "pi-agent"),
      cacheDir: join(dataDir, "cache", "user"),
      pluginsDir: join(dataDir, "plugins"),
    };
    this.#host = new Host(
      { name: "user", entry, init, ...timing, telemetry },
      {
        attach: (endpoint) => {
          endpoint.onNotice(WorkspaceNotices.peers, (payload) => this.peers.update(parsePeers(payload)));
          endpoint.onNotice(WorkspaceNotices.registry, (payload) => this.#set(parseRegistry(payload)));
          // Looked up at each call: a feature may answer a method after the host started (a feature's install can
          // start it).
          for (const method of Object.values(KernelMethodsForHosts)) {
            endpoint.handle(method, (params) => handlers.answer(method, { kind: "user" }, params));
          }
        },
        started: (value) => {
          this.#loaded(this.#registry);
          for (const { file, message } of (value as WorkspaceReady).errors) {
            log(`user host: ${file} failed to load: ${message}`);
          }
        },
        exited: (exit, willRestart) => {
          this.peers.update([]);
          this.#set(EMPTY_REGISTRY);
          for (const listener of [...this.#exited]) listener();
          log(`user host ${exit.reason}: ${exit.message}${willRestart ? ", restarting" : ""}`);
        },
      },
    );
  }

  get registry(): Registry {
    return this.#registry;
  }

  /** Starts the host; one that fails is restarted by its supervisor. */
  start(): void {
    // A failed start is logged by the host's `exited` hook.
    this.#host?.start().catch(() => {});
  }

  /** Stops the host for good. */
  stop(): void {
    this.#stopped = true;
    this.peers.update([]);
    this.#host?.stop();
  }

  async ready(): Promise<void> {
    const host = this.#host;
    if (host === undefined) return;
    // A failed start its supervisor retries (`starting` again) is no outcome yet: before the retry ends, the registry
    // is empty and the user's settings would read as the defaults. Each failure is logged by the `exited` hook.
    while (!this.#stopped && host.state !== "running" && host.state !== "failed") await host.start().catch(() => {});
  }

  async reload(): Promise<WorkspaceReady | undefined> {
    if (this.#host === undefined || this.#stopped) return undefined;
    this.#host.retry();
    try {
      const ready = (await this.#host.call(WorkspaceMethods.reload, null)) as WorkspaceReady;
      this.#loaded(this.#registry);
      return ready;
    } catch (error) {
      throw hostFailure(error, "internal");
    }
  }

  async call(method: string, params: unknown, caller: MethodCaller): Promise<unknown> {
    await this.ready();
    const host = this.#host;
    if (host?.state === "failed" && !this.#stopped) {
      // As a workspace's: started again once its restarts' window has room, else refused with why (DMN-1719).
      await host.start().catch((error: unknown) => {
        throw hostFailure(error, "internal");
      });
    }
    if (host === undefined || this.#stopped || !this.#methods.has(method)) {
      throw new RpcFailure("not_found", `the user's init file defines no method \`${method}\``);
    }
    return this.callHost(WorkspaceMethods.call, { method, params, caller } satisfies MethodCall);
  }

  async callHost(method: string, params: unknown): Promise<unknown> {
    const host = this.#host;
    // Do not wait on a host that called the kernel while loading its init.
    if (host?.state !== "running" || this.#stopped) throw new RpcFailure("not_found", "no running user host");
    try {
      return await host.call(method, params);
    } catch (error) {
      throw hostFailure(error, "internal");
    }
  }

  /** Tells the host the daemon stops and waits for its `daemon/stopping` listeners, at most `ms`. */
  async stopping(ms: number): Promise<void> {
    const host = this.#host;
    if (host === undefined || this.#stopped || host.state !== "running") return;
    // The host logs its listeners' failures, the `exited` hook a host that died: the daemon stops either way.
    await Promise.race([host.call(WorkspaceMethods.stopping, null).catch(() => {}), Bun.sleep(ms)]);
  }

  onChange(listener: (registry: Registry) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  onExited(listener: () => void): () => void {
    this.#exited.add(listener);
    return () => this.#exited.delete(listener);
  }

  notify(name: string, payload: unknown): void {
    const host = this.#host;
    if (host === undefined || this.#stopped) return;
    if (host.state === "running") host.notify(name, payload);
    else void this.ready().then(() => host.notify(name, payload));
  }

  #set(registry: Registry): void {
    this.#registry = registry;
    this.#methods = new Set(registry.methods.map((method) => method.name));
    for (const listener of [...this.#listeners]) listener(registry);
  }
}
