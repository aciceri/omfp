/**
 * The prompt history (DMN-216..DMN-218, PRT-127): the messages the user sends from a window (`threads.create`'s first
 * prompt, `thread.prompt`, `thread.steer`, `thread.follow_up`), recorded once the thread's host admitted them, and
 * `prompts.history`. A text sent again takes the new thread, workspace and time; the newest {@link KEPT} stay.
 * Agents' and workspaces' messages are not the user typing and are not recorded.
 */

import type { PromptHistory, PromptHistoryEntry } from "@omfp/protocol";
import type { CallContext, KernelContext } from "../kernel/context.ts";
import { Params } from "../kernel/errors.ts";
import type { Migrations } from "../kernel/store.ts";
import type { ThreadRuntime } from "../kernel/threads.ts";

/** The newest prompts kept (DMN-216). */
const KEPT = 1000;
/** `prompts.history`'s default and largest `limit` (PRT-127). */
const DEFAULT_LIMIT = 100;
const MAX_LIMIT = KEPT;

const MIGRATIONS = [
  `CREATE TABLE prompt_history (
    text TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    at INTEGER NOT NULL
  )`,
];

/** What the store runs for it (`Feature.migrations`). */
export const migrations: Migrations = { prompt_history: MIGRATIONS };

const installed = new WeakSet<KernelContext>();

export function install(k: KernelContext): void {
  k.store.migrate("prompt_history", MIGRATIONS);
  installed.add(k);
  k.methods.define("prompts.history", (raw): PromptHistory => {
    const params = new Params("prompts.history", raw);
    const query = {
      threadId: params.optionalString("threadId") ?? null,
      workspaceId: params.optionalString("workspaceId") ?? null,
      query: params.optionalString("query") ?? null,
      limit: Math.min(optionalCount(params, "limit") ?? DEFAULT_LIMIT, MAX_LIMIT),
    };
    const prompts = k.store.db
      .query<PromptHistoryEntry, typeof query>(
        `SELECT text, thread_id AS threadId, workspace_id AS workspaceId, at FROM prompt_history
         WHERE $query IS NULL OR $query = '' OR instr(lower(text), lower($query)) > 0
         ORDER BY thread_id IS $threadId DESC, workspace_id IS $workspaceId DESC, at DESC, rowid DESC
         LIMIT $limit`,
      )
      .all(query);
    return { prompts };
  });
}

/** Records `text`, admitted by `thread`, when the user sent it from a window and it is not blank (DMN-218). */
export function recordPrompt(k: KernelContext, call: CallContext, thread: ThreadRuntime, text: string): void {
  if (!installed.has(k) || call.principal.kind !== "window" || text.trim() === "") return;
  const db = k.store.db;
  db.transaction(() => {
    db.query(
      // A replaced row gets a new rowid: a text sent again is the newest even within the same millisecond.
      `INSERT OR REPLACE INTO prompt_history (text, thread_id, workspace_id, at)
       VALUES ($text, $threadId, $workspaceId, $at)`,
    ).run({ text, threadId: thread.id, workspaceId: thread.row.workspaceId, at: Date.now() });
    db.query(
      `DELETE FROM prompt_history WHERE rowid NOT IN
         (SELECT rowid FROM prompt_history ORDER BY at DESC, rowid DESC LIMIT $kept)`,
    ).run({ kept: KEPT });
  })();
}

/** A whole number at least 0, or `undefined` when absent or `null`. */
export function optionalCount(params: Params, key: string): number | undefined {
  const value = params.raw(key);
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw params.invalid(`\`${key}\` must be a whole number, at least 0`);
  }
  return value;
}
