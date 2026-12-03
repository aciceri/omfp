/**
 * The workspace method `activity.list` (`@omfp/flavor`'s `activity`, `src/activity.ts`): its params, its page and its
 * entries, shared by the plugin and `omfp:activity`.
 */

/** One call an agent of the workspace made of a protocol method (`agent/call`). */
export interface ActivityEntry {
  /** Increasing with every entry. */
  seq: number;
  /** When the call settled (Unix ms). */
  at: number;
  /** The thread whose agent made the call. */
  threadId: string;
  /** The caller's client name (`thread/<threadId>`). */
  client: string;
  /** The protocol method called. */
  method: string;
  /** Its params, strings over 200 characters cut. */
  params: unknown;
  /** The error's message when the call failed; `null` when it answered. */
  error: string | null;
}

/** `activity.list` params: all optional. */
export interface ListActivityParams {
  /** Only this thread's agent's calls. */
  threadId?: string | null;
  /** Only entries with a smaller `seq` (older ones). */
  before?: number | null;
  /** Only entries with a greater `seq` (newer ones). */
  after?: number | null;
  /** At most this many entries; default 50, at most 500. */
  limit?: number | null;
}

/** `activity.list` result. */
export interface ActivityPage {
  /** Newest first. */
  entries: ActivityEntry[];
  /** Entries matching the query were left out by the limit. */
  more: boolean;
}
