/**
 * The kernel's workspaces: folders (the workspaces root's directories and the command line's), each with one supervised
 * workspace host (`hosts/workspace.ts`) that loads its `.omfp/init.ts` and serves live eval. The host's last
 * `workspace.registry` notice is kept, so a `workspace.call` of a method the workspace does not define is answered
 * `not_found` without a round trip; a host that goes away forgets it until its restart sends a new one. The host's
 * calls to the kernel (`kernel.call`, which runs protocol methods with the workspace as principal, and the other
 * `KernelMethodsForHosts`) go to the handlers `hosts.handle` registered.
 */

import { readdirSync, readlinkSync, statSync } from "node:fs";
import { join } from "node:path";
import { isObject } from "@omfp/core";
import type { Workspace, WorkspaceFolder } from "@omfp/protocol";
import {
  type EvalParams,
  type EvalResult,
  KernelMethodsForHosts,
  type MethodCall,
  type MethodCaller,
  type Registry,
  type WorkspaceInit,
  WorkspaceMethods,
  WorkspaceNotices,
  type WorkspaceReady,
} from "../contracts.ts";
import { RpcFailure } from "../rpc.ts";
import { Host, type HostSpec } from "../supervisor.ts";
import type { TelemetryHub } from "../telemetry/hosts.ts";
import { type DeclaredSettings, mergeSettings } from "../workspace/settings.ts";
import type { HostHandlers } from "./context.ts";
import { hostFailure } from "./errors.ts";
import type { WorkspaceRow } from "./store.ts";

/** Deadlines and restart policy of a host (see `HostSpec`). */
export type HostTiming = Pick<HostSpec, "deadlineMs" | "drainMs" | "heartbeatMs" | "maxRestarts" | "restartWindowMs">;

/** How every workspace host of a daemon runs. */
export interface WorkspaceHosting {
  entry: URL | string;
  timing: HostTiming;
  /**
   * The daemon's data directory: each host's cache is `<dataDir>/cache/workspaces/<id>`, its plugins' data
   * `<dataDir>/workspaces/<id>/plugins`.
   */
  dataDir: string;
  /** The user's init file, loaded in every workspace before the workspace's own. */
  userInit: string | undefined;
  log(line: string): void;
  /** The kernel's telemetry, handed to each host. */
  telemetry: TelemetryHub;
  /** What answers the host's calls to the kernel. */
  handlers: HostHandlers;
  /** A notice of the host (`WorkspaceNotices`), after the runtime took what it keeps (the registry). */
  notice(workspace: WorkspaceRuntime, name: string, payload: unknown): void;
  /** The host went away (crash, missed deadline or heartbeat): what ran in it ended with it. */
  exited(workspace: WorkspaceRuntime): void;
  /** The host started: its init files loaded, and the registry it sent is what they declare. */
  started(workspace: WorkspaceRuntime): void;
}

/** What a workspace defines before its host told otherwise. */
export const EMPTY_REGISTRY: Registry = {
  methods: [],
  views: [],
  widgets: [],
  keys: [],
  jobs: [],
  windowModules: [],
  agents: null,
  slots: [],
  toolHooks: [],
  mcp: [],
  tools: [],
  uris: [],
  readers: [],
  searchProviders: [],
  settings: [],
  errors: [],
};

/**
 * A host's `workspace.registry` as the kernel takes it (DMN-1717): every list a list of records (the user host's
 * workspaces a list of paths) and every method named, which is all the kernel itself reads of it. The fields of an entry
 * stay as the host's registry wrote them: a feature that reads one in a message's handler fails at worst the host that
 * sent it.
 */
export function parseRegistry(payload: unknown): Registry {
  const registry = isObject(payload) ? payload : {};
  const broken = Object.keys(EMPTY_REGISTRY).find((key) => {
    const list = registry[key];
    if (key === "agents") return false;
    return !(
      Array.isArray(list) &&
      list.every((entry) => isObject(entry) && (key !== "methods" || typeof entry.name === "string"))
    );
  });
  const { modelProviders, localWorkspaces } = registry;
  if (modelProviders !== undefined && !(Array.isArray(modelProviders) && modelProviders.every(isObject))) {
    throw new RpcFailure("bad_request", "the host's registry needs `modelProviders` as a list of records");
  }
  if (
    localWorkspaces !== undefined &&
    !(Array.isArray(localWorkspaces) && localWorkspaces.every((path) => typeof path === "string"))
  ) {
    throw new RpcFailure("bad_request", "the host's registry needs `localWorkspaces` as a list of paths");
  }
  if (broken === undefined) return registry as unknown as Registry;
  throw new RpcFailure(
    "bad_request",
    `the host's registry needs \`${broken}\` as a list of records, methods with their names`,
  );
}

/** One workspace and its host. */
export class WorkspaceRuntime {
  readonly host: Host;
  #folders: WorkspaceFolder[];
  #registry: Registry = EMPTY_REGISTRY;
  #methods = new Set<string>();

  constructor(
    readonly row: WorkspaceRow,
    /** Its unique name; changed by the kernel only (`workspaces.update`). */
    public name: string,
    /** Its place in the left column; changed by the kernel only (`workspaces.reorder`). */
    public position: number,
    {
      entry,
      timing,
      dataDir,
      userInit,
      log,
      telemetry,
      handlers,
      notice,
      exited: hostExited,
      started: hostStarted,
    }: WorkspaceHosting,
  ) {
    this.#folders = topLevelFolders(row.path);
    const init: WorkspaceInit = {
      workspaceId: row.id,
      path: row.path,
      ...(userInit === undefined ? {} : { userInit }),
      cacheDir: join(dataDir, "cache", "workspaces", row.id),
      pluginsDir: join(dataDir, "workspaces", row.id, "plugins"),
      // Below the call and heartbeat deadline, so a stuck eval fails alone instead of restarting the host.
      evalTimeoutMs: Math.max(1, Math.floor(timing.deadlineMs / 2)),
    };
    this.host = new Host(
      { name: `workspace/${row.id}`, entry, init, ...timing, telemetry },
      {
        attach: (endpoint) => {
          for (const name of Object.values(WorkspaceNotices)) {
            endpoint.onNotice(name, (payload) => {
              if (name === WorkspaceNotices.registry) this.#setRegistry(parseRegistry(payload));
              notice(this, name, payload);
            });
          }
          // Looked up at each call, as in the user host.
          for (const method of Object.values(KernelMethodsForHosts)) {
            endpoint.handle(method, (params) =>
              handlers.answer(method, { kind: "workspace", workspace: this }, params),
            );
          }
        },
        started: (value) => {
          for (const { file, message } of (value as WorkspaceReady).errors) {
            log(`workspace ${this.name}: ${file} failed to load: ${message}`);
          }
          hostStarted(this);
        },
        exited: (exit, willRestart) => {
          this.#setRegistry(EMPTY_REGISTRY);
          log(`workspace ${this.name}: host ${exit.reason}: ${exit.message}${willRestart ? ", restarting" : ""}`);
          hostExited(this);
        },
      },
    );
  }

  /** Everything the workspace defines now (its host's last `workspace.registry`); empty while the host is down. */
  get registry(): Registry {
    return this.#registry;
  }

  #setRegistry(registry: Registry): void {
    this.#registry = registry;
    this.#methods = new Set(registry.methods.map((method) => method.name));
  }

  get id(): string {
    return this.row.id;
  }

  get path(): string {
    return this.row.path;
  }

  /** Its visible top-level directories, as last scanned. */
  get folders(): WorkspaceFolder[] {
    return this.#folders;
  }

  /** Scans its top-level directories again. */
  rescan(): void {
    this.#folders = topLevelFolders(this.row.path);
  }

  /**
   * What its init files' `ctx.settings` declare now (the user's, then the workspace's, merged in declaration order,
   * DMN-1204); nothing while its host is not running.
   */
  settings(): DeclaredSettings {
    return this.#registry.settings.reduce<DeclaredSettings>(
      (settings, { declared }) => mergeSettings(settings, declared),
      {},
    );
  }

  /** Resolves once its host runs, started first when needed, or failed to start (logged by the host). */
  async started(): Promise<void> {
    await this.#running().catch(() => {});
  }

  /** The methods it defines now (`init.ts`, evals), by name. */
  methods(): string[] {
    return [...this.#methods];
  }

  /** Calls `method` of its host itself (not a workspace method), once it runs; host failures are `internal`. */
  async callHost(method: string, params: unknown, deadlineMs?: number): Promise<unknown> {
    await this.#running();
    try {
      return await this.host.call(method, params, deadlineMs);
    } catch (error) {
      throw hostFailure(error, "internal");
    }
  }

  /** The protocol's view of the workspace, with its threads oldest first. */
  dto(threadIds: string[]): Workspace {
    return {
      id: this.id,
      name: this.name,
      path: this.path,
      folders: this.folders,
      threadIds,
      provenance: { createdBy: { kind: "user" } },
      createdAt: this.row.createdAt,
      position: this.position,
    };
  }

  /** Calls `method`, a method the workspace defines, as `caller`, once its host runs. */
  async call(method: string, params: unknown, caller: MethodCaller): Promise<unknown> {
    await this.#running();
    if (!this.#methods.has(method)) {
      throw new RpcFailure("not_found", `workspace ${this.name} defines no method \`${method}\``);
    }
    return await this.callHost(WorkspaceMethods.call, { method, params, caller } satisfies MethodCall);
  }

  /** Runs an eval in the workspace's host (a thread's `kernel.workspace_eval`). */
  async eval(params: EvalParams): Promise<EvalResult> {
    return (await this.callHost(WorkspaceMethods.eval, params)) as EvalResult;
  }

  /**
   * Sends a notice (`HostNotices`) to its host: at once when it runs, else once it started (started when needed), in
   * order; a host that fails to start hears nothing.
   */
  notify(name: string, payload: unknown): void {
    if (this.host.state === "running") this.host.notify(name, payload);
    else
      this.host.start().then(
        () => this.host.notify(name, payload),
        () => {},
      );
  }

  /** Sends a notice (`HostNotices`) to its host when it runs; nothing otherwise. */
  notifyRunning(name: string, payload: unknown): void {
    if (this.host.state === "running") this.host.notify(name, payload);
  }

  /** Tells a running host the daemon stops and waits for its `daemon/stopping` listeners, at most `ms`. */
  async stopping(ms: number): Promise<void> {
    if (this.host.state !== "running") return;
    // The host logs its listeners' failures, the `exited` hook a host that died: the daemon stops either way.
    await Promise.race([this.host.call(WorkspaceMethods.stopping, null).catch(() => {}), Bun.sleep(ms)]);
  }

  async #running(): Promise<void> {
    if (this.host.state === "running") return;
    try {
      await this.host.start();
    } catch (error) {
      throw hostFailure(error, "internal");
    }
  }
}

/**
 * The visible top-level directories of `path`, symlinks to directories included, by name (D-11, DMN-022). A link whose
 * target cannot be inspected (dangling, a cycle, no permission) is skipped, as Rust's `Path::is_dir` skips it: one
 * broken entry never hides the others.
 */
export function topLevelFolders(path: string): WorkspaceFolder[] {
  const folders: WorkspaceFolder[] = [];
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue;
    const full = join(path, entry.name);
    if (entry.isDirectory()) {
      folders.push({ name: entry.name, path: full });
    } else if (entry.isSymbolicLink()) {
      const target = linkedDirectory(full);
      if (target !== undefined) folders.push({ name: entry.name, path: full, target });
    }
  }
  return folders.sort((a, b) => a.name.localeCompare(b.name));
}

/** The target of the link at `path`, as written, when it leads to a directory; `undefined` when it cannot be followed. */
function linkedDirectory(path: string): string | undefined {
  try {
    return statSync(path).isDirectory() ? readlinkSync(path) : undefined;
  } catch {
    return undefined;
  }
}

/** `base`, or `base<separator>2`, `base<separator>3`, … : the first that `taken` does not hold (Rust's `names::unique`). */
export function uniqueName(base: string, taken: (candidate: string) => boolean, separator = " "): string {
  let name = base;
  for (let n = 2; taken(name); n++) name = `${base}${separator}${n}`;
  return name;
}
