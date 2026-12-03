/**
 * The kernel's side of the user host (DMN-1205, `hosts/user.ts`): one supervised host loading the user's init file
 * alone, started with the workspace hosts and stopped with them. Its last `workspace.registry` notice is kept (empty
 * while the host is down, or without a user init file) and heard by `onChange` listeners: the settings feature makes
 * the daemon-wide settings and keymap of it.
 */

import { join } from "node:path";
import { type Registry, type UserInit, WorkspaceMethods, WorkspaceNotices, type WorkspaceReady } from "../contracts.ts";
import { Host } from "../supervisor.ts";
import type { UserHost } from "./context.ts";
import { hostFailure } from "./errors.ts";
import { EMPTY_REGISTRY, type HostTiming } from "./workspaces.ts";

/** How the user host runs. */
export interface UserHosting {
  entry: URL | string;
  timing: HostTiming;
  /** The daemon's data directory: the host's cache is `<dataDir>/cache/user`. */
  dataDir: string;
  log(line: string): void;
}

/** The user host of a kernel; without a user init file, nothing runs and the registry stays empty. */
export class UserHostRuntime implements UserHost {
  readonly #host: Host | undefined;
  #registry: Registry = EMPTY_REGISTRY;
  readonly #listeners = new Set<(registry: Registry) => void>();
  /** The kernel stopped it: nothing starts it again. */
  #stopped = false;

  constructor(file: string | undefined, { entry, timing, dataDir, log }: UserHosting) {
    if (file === undefined) return;
    const init: UserInit = { userInit: file, cacheDir: join(dataDir, "cache", "user") };
    this.#host = new Host(
      { name: "user", entry, init, ...timing },
      {
        attach: (endpoint) => {
          endpoint.onNotice(WorkspaceNotices.registry, (payload) => this.#set(payload as Registry));
        },
        started: (value) => {
          for (const { file, message } of (value as WorkspaceReady).errors) {
            log(`user host: ${file} failed to load: ${message}`);
          }
        },
        exited: (exit, willRestart) => {
          this.#set(EMPTY_REGISTRY);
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
    this.#host?.start().catch(() => {});
  }

  /** Stops the host for good. */
  stop(): void {
    this.#stopped = true;
    this.#host?.stop();
  }

  async ready(): Promise<void> {
    const host = this.#host;
    if (host === undefined || this.#stopped || host.state === "running" || host.state === "failed") return;
    await host.start().catch(() => {});
  }

  async reload(): Promise<WorkspaceReady | undefined> {
    if (this.#host === undefined || this.#stopped) return undefined;
    try {
      return (await this.#host.call(WorkspaceMethods.reload, null)) as WorkspaceReady;
    } catch (error) {
      throw hostFailure(error, "internal");
    }
  }

  onChange(listener: (registry: Registry) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #set(registry: Registry): void {
    this.#registry = registry;
    for (const listener of [...this.#listeners]) listener(registry);
  }
}
