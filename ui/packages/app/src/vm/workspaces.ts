/**
 * The Workspace widget (UI-025): the current workspace (the selected thread's, else the draft's) with its top-level
 * folders (DMN-022), and a warning when several threads work in it (DMN-027).
 */

import type { ThreadSummary, Workspace } from "@omfp/protocol";
import { isArchived } from "./threads.ts";

/** One top-level folder of a workspace. */
export interface FolderRow {
  /** Entry name in the workspace folder. */
  readonly name: string;
  /** For a symlink: its target, as written in the link. */
  readonly target: string | undefined;
}

/** One workspace. */
export interface WorkspaceRow {
  readonly id: string;
  readonly name: string;
  readonly path: string;
  /** Non-archived threads living in it. */
  readonly threadCount: number;
  /** More than one thread works in it (DMN-027). */
  readonly shared: boolean;
  readonly folders: readonly FolderRow[];
}

/**
 * The window's current workspace (UI-100): the selected thread's (`selected` is its summary in the index), else the
 * draft thread's (UI-023), else none. While the selected thread is not in the index yet, none: never the draft's.
 */
export function currentWorkspaceId(
  selectedId: string | undefined,
  selected: ThreadSummary | undefined,
  draft: { readonly workspaceId: string } | undefined,
): string | undefined {
  return selectedId === undefined ? draft?.workspaceId : selected?.workspaceId;
}

/** The row of `workspace`. */
export function workspaceRow(workspace: Workspace, threads: readonly ThreadSummary[]): WorkspaceRow {
  const threadCount = threads.filter((thread) => !isArchived(thread) && thread.workspaceId === workspace.id).length;
  return {
    id: workspace.id,
    name: workspace.name,
    path: workspace.path,
    threadCount,
    shared: threadCount > 1,
    folders: workspace.folders.map((folder) => ({ name: folder.name, target: folder.target ?? undefined })),
  };
}
