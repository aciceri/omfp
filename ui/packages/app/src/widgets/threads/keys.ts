/** The left column's window-local state (UI-020, UI-022, UI-026, UI-240, UI-740, UI-1064). */
import { windowKey } from "../../sdk/index.ts";
import { decodeIds, type Seen } from "../../vm/threads.ts";

/** The filter query of this window. */
export const THREAD_QUERY = windowKey<string>("threads/query", "");
/** Workspace ids whose section is collapsed, kept across reloads (UI-022). */
export const COLLAPSED_WORKSPACES = windowKey<readonly string[]>("threads/collapsed", [], decodeIds);
/** Thread ids whose children are collapsed under them, kept across reloads (UI-1064). */
export const COLLAPSED_PARENTS = windowKey<readonly string[]>("threads/collapsedParents", [], decodeIds);
/** Workspace ids whose archived threads are listed (UI-026); collapsed by default. */
export const ARCHIVED_OPEN = windowKey<readonly string[]>("threads/archivedOpen", []);
/** Workspace ids whose declared jobs are listed under `Jobs (N)` (UI-740); collapsed by default. */
export const JOBS_OPEN = windowKey<readonly string[]>("threads/jobsOpen", []);
/** `updatedAt` of each thread when this window last showed it (UI-020). */
export const SEEN = windowKey<Seen>("threads/seen", new Map());
/** The thread whose spawned tree the column shows (UI-240); `undefined` shows every thread. */
export const SPAWNED_BY = windowKey<string | undefined>("threads/spawnedBy", undefined);
/** Whether the column shows only chats whose queue is falling behind (UI-2117). */
export const LAGGING_ONLY = windowKey<boolean>("threads/laggingOnly", false);
