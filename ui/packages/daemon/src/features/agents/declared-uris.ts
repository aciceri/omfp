/**
 * The URI schemes of init files and evals (`ctx.agents.uri`), kernel side: `agents.read` of a `<scheme>://…` URI whose
 * scheme the caller's workspace declares goes to the workspace's host (`workspace.uri_read`, `workspace/uris.ts`) with
 * a deadline; the caller's `read` aborted cancels it there (`agents.read_cancel` → `workspace.uri_cancel`).
 */

import { type UriRead, type UriText, WorkspaceMethods } from "../../contracts.ts";
import type { KernelContext } from "../../kernel/context.ts";
import type { WorkspaceRuntime } from "../../kernel/workspaces.ts";

/** The deadline of one read in the workspace host. */
const READ_DEADLINE_MS = 5 * 60_000;

/** `<scheme>://…`: the scheme. */
const SCHEME = /^([a-z][a-z0-9+.-]*):\/\//;

/** The scheme of `uri`, else `undefined`. */
export function schemeOf(uri: string): string | undefined {
  return SCHEME.exec(uri)?.[1];
}

/** The reads of declared schemes running in workspace hosts, by `<threadId>/<toolCallId>`. */
export class DeclaredUriReads {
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
    const { workspace } = this.k.threads.require(threadId);
    if (workspace.host.state === "starting") await workspace.host.start().catch(() => {});
    if (!workspace.registry.uris.some((declared) => declared.scheme === scheme)) return undefined;
    const readId = `${threadId}/${toolCallId ?? `read-${++this.#next}`}`;
    const params: UriRead = { readId, uri, threadId, folders: workspace.folders.map((folder) => folder.path) };
    this.#running.set(readId, workspace);
    try {
      return (await workspace.callHost(WorkspaceMethods.uriRead, params, READ_DEADLINE_MS)) as UriText;
    } finally {
      this.#running.delete(readId);
    }
  }

  /** Cancels the caller's read made by `toolCallId`; none running, nothing to do. */
  cancel(threadId: string, toolCallId: string): Promise<void> {
    return this.#cancel(`${threadId}/${toolCallId}`);
  }

  async #cancel(readId: string): Promise<void> {
    const workspace = this.#running.get(readId);
    if (workspace === undefined || workspace.host.state !== "running") return;
    await workspace.callHost(WorkspaceMethods.uriCancel, { readId });
  }
}
