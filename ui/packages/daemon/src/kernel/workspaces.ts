/**
 * The kernel's workspaces: the folders given on the command line, each with one supervised workspace host
 * (`hosts/workspace.ts`) that loads its `.omfp/init.ts` and serves live eval. The host's last `workspace.registry`
 * notice is kept, so a `workspace.call` of a method the workspace does not define is answered `not_found` without a
 * round trip; a host that goes away forgets it until its restart sends a new one.
 */

import { readdirSync, readlinkSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import type { Workspace, WorkspaceFolder } from "@omfp/protocol";
import {
  type EvalParams,
  type EvalResult,
  type MethodCall,
  type Registry,
  type WorkspaceInit,
  WorkspaceMethods,
  WorkspaceNotices,
  type WorkspaceReady,
} from "../contracts.ts";
import { RpcFailure } from "../rpc.ts";
import { Host, type HostSpec } from "../supervisor.ts";
import { hostFailure } from "./errors.ts";
import type { WorkspaceRow } from "./store.ts";

/** Deadlines and restart policy of a host (see `HostSpec`). */
export type HostTiming = Pick<HostSpec, "deadlineMs" | "heartbeatMs" | "maxRestarts" | "restartWindowMs">;

/** How every workspace host of a daemon runs. */
export interface WorkspaceHosting {
  entry: URL | string;
  timing: HostTiming;
  /** The user's init file, loaded in every workspace before the workspace's own. */
  userInit: string | undefined;
  log(line: string): void;
}

/** One workspace and its host. */
export class WorkspaceRuntime {
  readonly host: Host;
  readonly folders: WorkspaceFolder[];
  #methods = new Set<string>();

  constructor(
    readonly row: WorkspaceRow,
    readonly name: string,
    readonly position: number,
    { entry, timing, userInit, log }: WorkspaceHosting,
  ) {
    this.folders = topLevelFolders(row.path);
    const init: WorkspaceInit = {
      workspaceId: row.id,
      path: row.path,
      ...(userInit === undefined ? {} : { userInit }),
      // Below the call and heartbeat deadline, so a stuck eval fails alone instead of restarting the host.
      evalTimeoutMs: Math.max(1, Math.floor(timing.deadlineMs / 2)),
    };
    this.host = new Host(
      { name: `workspace/${row.id}`, entry, init, ...timing },
      {
        attach: (endpoint) => {
          endpoint.onNotice(WorkspaceNotices.registry, (payload) => {
            this.#methods = new Set((payload as Registry).methods.map((method) => method.name));
          });
        },
        started: (value) => {
          for (const { file, message } of (value as WorkspaceReady).errors) {
            log(`workspace ${this.name}: ${file} failed to load: ${message}`);
          }
        },
        exited: (exit, willRestart) => {
          this.#methods = new Set();
          log(`workspace ${this.name}: host ${exit.reason}: ${exit.message}${willRestart ? ", restarting" : ""}`);
        },
      },
    );
  }

  get id(): string {
    return this.row.id;
  }

  get path(): string {
    return this.row.path;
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

  /** Calls `method`, a method the workspace defines, once its host runs. */
  async call(method: string, params: unknown): Promise<unknown> {
    await this.#running();
    if (!this.#methods.has(method)) {
      throw new RpcFailure("not_found", `workspace ${this.name} defines no method \`${method}\``);
    }
    try {
      return await this.host.call(WorkspaceMethods.call, { method, params } satisfies MethodCall);
    } catch (error) {
      throw hostFailure(error, "internal");
    }
  }

  /** Runs an eval in the workspace's host (a thread's `kernel.workspace_eval`). */
  async eval(params: EvalParams): Promise<EvalResult> {
    await this.#running();
    try {
      return (await this.host.call(WorkspaceMethods.eval, params)) as EvalResult;
    } catch (error) {
      throw hostFailure(error, "internal");
    }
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

/** The visible top-level directories of `path`, symlinks to directories included, by name (D-11). */
function topLevelFolders(path: string): WorkspaceFolder[] {
  const folders: WorkspaceFolder[] = [];
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue;
    const full = join(path, entry.name);
    if (entry.isDirectory()) {
      folders.push({ name: entry.name, path: full });
    } else if (entry.isSymbolicLink() && statSync(full, { throwIfNoEntry: false })?.isDirectory()) {
      folders.push({ name: entry.name, path: full, target: readlinkSync(full) });
    }
  }
  return folders.sort((a, b) => a.name.localeCompare(b.name));
}

/** The workspace names of `paths`, in order: each folder's name, made unique with a `-<n>` suffix. */
export function workspaceNames(paths: string[]): string[] {
  const taken = new Set<string>();
  return paths.map((path) => {
    const base = basename(path);
    let name = base;
    for (let n = 2; taken.has(name); n++) name = `${base}-${n}`;
    taken.add(name);
    return name;
  });
}
