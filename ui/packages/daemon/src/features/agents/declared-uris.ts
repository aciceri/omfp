/**
 * The URI schemes and file readers of init files and evals (`ctx.agents.uri`, `ctx.agents.reader`), kernel side:
 * `agents.read` of a `<scheme>://…` URI whose scheme the caller's workspace declares goes to the workspace's host
 * (`workspace.uri_read`, `workspace/uris.ts`) with a deadline, and so does `agents.read_file` of a file to the reader
 * the workspace declares under that name (`workspace.file_read`); the caller's `read` aborted cancels either there
 * (`agents.read_cancel` → `workspace.read_cancel`).
 */

import { type FileRead, type FileText, type UriRead, type UriText, WorkspaceMethods } from "../../contracts.ts";
import type { KernelContext } from "../../kernel/context.ts";
import type { WorkspaceRuntime } from "../../kernel/workspaces.ts";
import { RpcFailure } from "../../rpc.ts";
import type { ReadFile } from "./contract.ts";

/** The deadline of one read in the workspace host. */
const READ_DEADLINE_MS = 5 * 60_000;

/** `<scheme>://…`: the scheme. */
const SCHEME = /^([a-z][a-z0-9+.-]*):\/\//;

/** The scheme of `uri`, else `undefined`. */
export function schemeOf(uri: string): string | undefined {
  return SCHEME.exec(uri)?.[1];
}

/** The reads of declared schemes and readers running in workspace hosts, by `<threadId>/<toolCallId>`. */
export class DeclaredReads {
  readonly #running = new Map<string, WorkspaceRuntime>();
  #next = 0;

  constructor(private readonly k: KernelContext) {
    // A thread's host that stopped or failed cannot cancel its reads itself: they are cancelled for it.
    k.threads.onEvent((thread, event) => {
      if (event.kind !== "process" || (event.state.state !== "stopped" && event.state.state !== "failed")) return;
      for (const readId of this.#running.keys()) {
        if (!readId.startsWith(`${thread.id}/`)) continue;
        this.#cancel(readId).catch((error: unknown) => {
          k.log(`thread ${thread.id}: cannot cancel its read ${readId}: ${String(error)}`);
        });
      }
    });
  }

  /**
   * Reads `uri` for the caller's thread when its workspace declares the scheme (its host started first, when it is
   * starting with the thread); `undefined` when it does not.
   */
  async read(threadId: string, uri: string, toolCallId: string | undefined): Promise<UriText | undefined> {
    const scheme = schemeOf(uri);
    if (scheme === undefined) return undefined;
    const workspace = await this.#workspace(threadId);
    if (!workspace.registry.uris.some((declared) => declared.scheme === scheme)) return undefined;
    return (await this.#call(workspace, threadId, toolCallId, WorkspaceMethods.uriRead, (readId, folders) => {
      const params: UriRead = { readId, uri, threadId, folders };
      return params;
    })) as UriText;
  }

  /** Reads a file with the reader the caller's workspace declares as `file.reader`; `not_found` without one. */
  async readFile(threadId: string, file: ReadFile): Promise<FileText> {
    const workspace = await this.#workspace(threadId);
    if (!workspace.registry.readers.some((declared) => declared.name === file.reader)) {
      throw new RpcFailure("not_found", `this workspace declares no file reader ${file.reader}`);
    }
    const { toolCallId, ...read } = file;
    return (await this.#call(workspace, threadId, toolCallId, WorkspaceMethods.fileRead, (readId, folders) => {
      const params: FileRead = { ...read, readId, threadId, folders };
      return params;
    })) as FileText;
  }

  /** Cancels the caller's read made by `toolCallId`; none running, nothing to do. */
  cancel(threadId: string, toolCallId: string): Promise<void> {
    return this.#cancel(`${threadId}/${toolCallId}`);
  }

  async #cancel(readId: string): Promise<void> {
    const workspace = this.#running.get(readId);
    if (workspace === undefined || workspace.host.state !== "running") return;
    await workspace.callHost(WorkspaceMethods.readCancel, { readId });
  }

  /** The caller's workspace, its host started first when it is starting with the thread. */
  async #workspace(threadId: string): Promise<WorkspaceRuntime> {
    const { workspace } = this.k.threads.require(threadId);
    // A failed start is logged by the host's `exited` hook; a host that cannot start declares no scheme.
    if (workspace.host.state === "starting") await workspace.host.start().catch(() => {});
    return workspace;
  }

  /** Calls `method` of the workspace's host with the params `params` makes, as a read `cancel` can reach. */
  async #call(
    workspace: WorkspaceRuntime,
    threadId: string,
    toolCallId: string | undefined,
    method: string,
    params: (readId: string, folders: string[]) => UriRead | FileRead,
  ): Promise<unknown> {
    const readId = `${threadId}/${toolCallId ?? `read-${++this.#next}`}`;
    const folders = workspace.folders.map((folder) => folder.path);
    this.#running.set(readId, workspace);
    try {
      return await workspace.callHost(method, params(readId, folders), READ_DEADLINE_MS);
    } finally {
      this.#running.delete(readId);
    }
  }
}
