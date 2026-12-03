/**
 * The activity log (AGT-072, DMN-160, DMN-161, PRT-086): every call of a thread's agent to a protocol method (the
 * `@omfp/protocol` table) beyond connecting and reading, recorded once it answered, with its params (strings over
 * {@link MAX_STRING_CHARS} characters cut, `terminals.input` data redacted) and its error; the newest {@link KEPT}
 * stay. `activity.list` pages it, newest first. The kernel's own methods for its hosts are not logged.
 */

import { type ActivityEntry, type ActivityPage, METHODS, type MethodName } from "@omfp/protocol";
import type { KernelContext } from "../kernel/context.ts";
import { Params, toErrorBody } from "../kernel/errors.ts";
import { optionalCount } from "./history.ts";

/** The newest entries kept (DMN-160). */
const KEPT = 10_000;
/** Longer strings of logged params are cut to this many characters (DMN-161). */
const MAX_STRING_CHARS = 200;
/** `activity.list`'s default and largest `limit` (PRT-086). */
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 500;

/** Methods that only connect or read: never logged (the Rust daemon's `Connect` and `Read` permissions). */
const UNLOGGED = new Set([
  "system.hello",
  "subscribe",
  "unsubscribe",
  "watch",
  "widgets.report",
  "windows.answer",
  "fs.complete",
  "threads.search",
  "activity.list",
  "prompts.history",
  "prompts.predict_word",
  "threads.list",
  "workspaces.list",
  "workspaces.read_file",
  "workspaces.find_file",
  "thread.models",
  "thread.thinking_levels",
  "thread.commands",
  "thread.tree",
  "thread.subagents",
  "thread.subagent_messages",
  "thread.state",
  "thread.session",
  "theme.get",
  "settings.get",
  "widgets.compile",
  "terminals.screen",
  "jobs.list",
  "jobs.runs",
  "views.errors",
  "windows.list",
  "windows.state",
  "workspaces.mcp_servers",
  "workspaces.check",
  "thread.mcp_servers",
  "mcp.tools",
  "auth.status",
  "auth.models",
  "auth.providers",
  "push.key",
  "push.devices",
]);

const MIGRATIONS = [
  `CREATE TABLE activity (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    at INTEGER NOT NULL,
    thread_id TEXT,
    client TEXT NOT NULL,
    method TEXT NOT NULL,
    params TEXT NOT NULL,
    error TEXT
  )`,
  "CREATE INDEX activity_thread ON activity (thread_id, seq)",
];

/** A row of the log: `params` is JSON text. */
type StoredEntry = Omit<ActivityEntry, "params"> & { params: string };

export function install(k: KernelContext): void {
  k.store.migrate("activity", MIGRATIONS);
  const db = k.store.db;
  const insert = db.query(
    `INSERT INTO activity (at, thread_id, client, method, params, error)
     VALUES ($at, $threadId, $client, $method, $params, $error)`,
  );
  const trim = db.query("DELETE FROM activity WHERE seq <= $oldest");
  k.methods.onCalled((method, params, call, error) => {
    // Only an agent's calls of protocol methods this daemon has, beyond connecting and reading (DMN-161): the
    // kernel's own methods for its hosts are plumbing, not actions.
    const logged = METHODS.includes(method as MethodName) && !UNLOGGED.has(method) && k.methods.has(method);
    if (call.principal.kind !== "agent" || !logged) return;
    const shown =
      method === "terminals.input" && typeof params === "object" && params !== null
        ? { ...params, data: "[redacted]" }
        : params;
    try {
      const { lastInsertRowid } = insert.run({
        at: Date.now(),
        threadId: call.principal.threadId,
        client: call.client,
        method,
        params: JSON.stringify(shorten(shown) ?? null),
        error: error === undefined ? null : toErrorBody(error).message,
      });
      trim.run({ oldest: Number(lastInsertRowid) - KEPT });
    } catch (failure) {
      k.log(`cannot log an agent's call of ${method}: ${String(failure)}`);
    }
  });
  k.methods.define("activity.list", (raw): ActivityPage => {
    const params = new Params("activity.list", raw);
    const limit = Math.min(optionalCount(params, "limit") ?? DEFAULT_LIMIT, MAX_LIMIT);
    const rows = db
      .query<StoredEntry, Record<string, string | number | null>>(
        `SELECT seq, at, thread_id AS threadId, client, method, params, error FROM activity
         WHERE ($threadId IS NULL OR thread_id = $threadId) AND ($before IS NULL OR seq < $before)
           AND ($after IS NULL OR seq > $after)
         ORDER BY seq DESC LIMIT $limit`,
      )
      .all({
        threadId: params.optionalString("threadId") ?? null,
        before: optionalCount(params, "before") ?? null,
        after: optionalCount(params, "after") ?? null,
        limit: limit + 1,
      });
    return {
      entries: rows.slice(0, limit).map((row) => ({ ...row, params: JSON.parse(row.params) as unknown })),
      more: rows.length > limit,
    };
  });
}

/** `value` with every string longer than {@link MAX_STRING_CHARS} characters cut to that many and `…`. */
function shorten(value: unknown): unknown {
  if (typeof value === "string") {
    const chars = [...value];
    return chars.length > MAX_STRING_CHARS ? `${chars.slice(0, MAX_STRING_CHARS).join("")}…` : value;
  }
  if (Array.isArray(value)) return value.map(shorten);
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([key, field]) => [key, shorten(field)]));
  }
  return value;
}
