/**
 * The activity log (UI-241's data): every call a thread's agent of this workspace made of a protocol method beyond
 * connecting and reading (`agent/call`), in a SQLite database of the plugin's `ctx.dataDir` (`activity.sqlite`), the
 * newest `keep` kept. `activity.list` (a workspace method, `omfp:activity` calls it through `workspace.call`) pages
 * it, newest first. Workspace hosts only (`inject: ["omfp"]`): each workspace keeps its own agents' log.
 */

import { Database } from "bun:sqlite";
import { join } from "node:path";
import { type Context, RpcFailure } from "@omfp/daemon/workspace";
import type { ActivityEntry, ActivityPage } from "./widgets/activity/types.ts";

/** What `activity` takes. */
export interface ActivityOptions {
  /** The newest entries kept; default 10,000. */
  keep?: number;
}

const DEFAULT_KEEP = 10_000;
/** `activity.list`'s default and largest `limit`. */
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 500;

/** Methods that only connect or read: never logged. */
const UNLOGGED = new Set([
  "system.hello",
  "subscribe",
  "unsubscribe",
  "watch",
  "subscribe.pending",
  "widgets.report",
  "windows.answer",
  "fs.complete",
  "threads.search",
  "prompts.history",
  "threads.list",
  "workspaces.list",
  "workspaces.read_file",
  "workspaces.find_file",
  "thread.models",
  "thread.thinking_levels",
  "thread.commands",
  "thread.tree",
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

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS activity (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    at INTEGER NOT NULL,
    thread_id TEXT NOT NULL,
    client TEXT NOT NULL,
    method TEXT NOT NULL,
    params TEXT NOT NULL,
    error TEXT
  )`,
  "CREATE INDEX IF NOT EXISTS activity_thread ON activity (thread_id, seq)",
];

/** A row of the log: `params` is JSON text. */
type StoredEntry = Omit<ActivityEntry, "params"> & { params: string };

export function activity(ctx: Context, options: ActivityOptions = {}): void {
  const keep = options.keep ?? DEFAULT_KEEP;
  if (!Number.isInteger(keep) || keep < 1) throw new TypeError("activity: `keep` must be a whole number, at least 1");
  const db = new Database(join(ctx.dataDir, "activity.sqlite"), { create: true, strict: true });
  ctx.effect(() => () => db.close(), "activity.sqlite");
  db.run("PRAGMA busy_timeout = 5000");
  for (const statement of SCHEMA) db.run(statement);
  const insert = db.query(
    `INSERT INTO activity (at, thread_id, client, method, params, error)
     VALUES ($at, $threadId, $client, $method, $params, $error)`,
  );
  const trim = db.query("DELETE FROM activity WHERE seq <= $oldest");

  ctx.on("agent/call", (call) => {
    if (UNLOGGED.has(call.method)) return;
    const { lastInsertRowid } = insert.run({
      at: call.at,
      threadId: call.threadId,
      client: call.client,
      method: call.method,
      params: JSON.stringify(call.params ?? null),
      error: call.error,
    });
    trim.run({ oldest: Number(lastInsertRowid) - keep });
  });

  ctx.methods.define("activity.list", (raw): ActivityPage => {
    const params = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
    const threadId = params.threadId ?? null;
    if (threadId !== null && typeof threadId !== "string") throw invalid("`threadId` must be a string");
    const limit = Math.min(count(params, "limit") ?? DEFAULT_LIMIT, MAX_LIMIT);
    const rows = db
      .query<StoredEntry, Record<string, string | number | null>>(
        `SELECT seq, at, thread_id AS threadId, client, method, params, error FROM activity
         WHERE ($threadId IS NULL OR thread_id = $threadId) AND ($before IS NULL OR seq < $before)
           AND ($after IS NULL OR seq > $after)
         ORDER BY seq DESC LIMIT $limit`,
      )
      .all({
        threadId,
        before: count(params, "before") ?? null,
        after: count(params, "after") ?? null,
        limit: limit + 1,
      });
    return {
      entries: rows.slice(0, limit).map((row) => ({ ...row, params: JSON.parse(row.params) as unknown })),
      more: rows.length > limit,
    };
  });
}

/** A whole number at least 0 under `key`, or `undefined` when absent or `null`; `bad_request` otherwise. */
function count(params: Record<string, unknown>, key: string): number | undefined {
  const value = params[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw invalid(`\`${key}\` must be a whole number, at least 0`);
  }
  return value;
}

function invalid(message: string): RpcFailure {
  return new RpcFailure("bad_request", `activity.list: ${message}`);
}
