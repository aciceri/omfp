/**
 * The kernel's persistent store: one SQLite file (`bun:sqlite`) in the data directory holding the workspaces the
 * daemon has seen (their first sighting is their `createdAt`) and the threads with their title, provenance, placement
 * and times. Thread transcripts are not here: they live in each harness's session directory.
 *
 * Features keep their own tables in the same file: `migrate(feature, statements)` runs, in order, the statements of
 * `feature` it has not run yet (one transaction each, counted in `feature_migrations`), so a feature appends statements
 * and never edits one that shipped. The kernel's own tables are the feature `kernel`.
 */

import { Database } from "bun:sqlite";
import { decode } from "@omfp/core";
import { CreatedBy, ForkOrigin, isThreadToolName, ProfileName, type TitleSource } from "@omfp/protocol";

import { type Binding, readBinding } from "../agent/binding.ts";
import { RpcFailure } from "../rpc.ts";

/** A stored workspace. */
export interface WorkspaceRow {
  id: string;
  path: string;
  createdAt: number;
  /** Its unique name; `null` until the kernel named it. */
  name: string | null;
  /** Its place in the left column, from 0; `null` until the kernel placed it. */
  position: number | null;
  /** When `workspaces.remove` forgot it; `null` while it is a workspace. */
  removedAt: number | null;
}

/** A stored thread. */
export interface ThreadRow {
  readonly harness?: Binding;
  readonly swarmId?: string;
  id: string;
  workspaceId: string;
  title: string;
  titleSource: TitleSource;
  /** The `system.hello` client name of the connection that created it, or the agent's or job's name. */
  client: string | null;
  readonly createdBy: Readonly<CreatedBy>;
  createdAt: number;
  updatedAt: number;
  /** Its place among the threads of its workspace, from 0. */
  position: number;
  /** When it was archived (PRT-231); `null` while it is not. */
  archivedAt: number | null;
  /** When a daemon stop, exit or crash interrupted its turn (PRT-229); `null` otherwise. */
  interruptedAt: number | null;
  /** The thread it was forked from (`threads.fork`); `null` for a thread that is no fork. */
  readonly forkedFrom: ForkOrigin | null;
  /** The thread whose agent started it as its child (AGT-420); `null` for a thread without a parent. */
  parentThreadId: string | null;
  /** A child windows may show but not send anything (AGT-421); always `false` without a parent. */
  readOnly: boolean;
  /** Its parents up to a thread without one: 0 without a parent (AGT-420). */
  depth: number;
  /** Its tool list (AGT-500): the only tools its agent has; `null` for every tool. Fixed when it is created. */
  readonly tools: readonly string[] | null;
  /** A disposable thread (DMN-1400): deleted once its run settled and nothing waits for it. Fixed when created. */
  ephemeral: boolean;
}

/** The kernel's own tables. */
const KERNEL_MIGRATIONS = [
  `CREATE TABLE IF NOT EXISTS workspaces (
    id TEXT PRIMARY KEY,
    path TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS threads (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    title TEXT NOT NULL,
    title_source TEXT NOT NULL,
    client TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    position INTEGER NOT NULL
  )`,
  `ALTER TABLE threads ADD COLUMN created_by TEXT NOT NULL DEFAULT '{"kind":"user"}'`,
  "ALTER TABLE workspaces ADD COLUMN name TEXT",
  "ALTER TABLE workspaces ADD COLUMN position INTEGER",
  "ALTER TABLE workspaces ADD COLUMN removed_at INTEGER",
  "ALTER TABLE threads ADD COLUMN archived_at INTEGER",
  "ALTER TABLE threads ADD COLUMN interrupted_at INTEGER",
  "ALTER TABLE threads ADD COLUMN forked_from TEXT",
  "ALTER TABLE threads ADD COLUMN parent_thread_id TEXT",
  "ALTER TABLE threads ADD COLUMN read_only INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE threads ADD COLUMN depth INTEGER NOT NULL DEFAULT 0",
  // A JSON array of tool names, or NULL for every tool (AGT-500).
  "ALTER TABLE threads ADD COLUMN tools TEXT",
  // 1 for a disposable thread (DMN-1400).
  "ALTER TABLE threads ADD COLUMN ephemeral INTEGER NOT NULL DEFAULT 0",
  // NULL identifies every pre-profile thread as Pi. Never replace an unknown binding with that default.
  "ALTER TABLE threads ADD COLUMN harness TEXT",
  "ALTER TABLE threads ADD COLUMN swarm_id TEXT",
  // Before DMN-1720 a daemon ignored later steps and resumed *every* row in threads with Pi (DMN-1774).
  "ALTER TABLE threads RENAME TO agent_threads",
];

/**
 * One-time ordering backfill for existing stores (DMN-1922): puts the most recently updated threads first in each
 * workspace and the workspaces with the most recent active chats first, without touching the `kernel` migration count.
 */
const RECENT_ORDER_MIGRATIONS = [
  `UPDATE agent_threads
   SET position = (
     SELECT ranked.pos
     FROM (
       SELECT id, ROW_NUMBER() OVER (PARTITION BY workspace_id ORDER BY updated_at DESC, created_at DESC, id DESC) - 1 AS pos
       FROM agent_threads
     ) AS ranked
     WHERE ranked.id = agent_threads.id
   )`,
  `UPDATE workspaces
   SET position = (
     SELECT ranked.pos
     FROM (
       SELECT w.id,
         ROW_NUMBER() OVER (
           ORDER BY
             CASE WHEN MAX(t.updated_at) IS NULL THEN 1 ELSE 0 END ASC,
             MAX(t.updated_at) DESC,
             w.position ASC,
             w.id ASC
         ) - 1 AS pos
       FROM workspaces w
       LEFT JOIN agent_threads t
         ON t.workspace_id = w.id
        AND t.archived_at IS NULL
        AND t.ephemeral = 0
        AND t.parent_thread_id IS NULL
        AND json_valid(t.created_by)
        AND json_extract(t.created_by, '$.kind') != 'job'
       WHERE w.removed_at IS NULL AND w.position IS NOT NULL
       GROUP BY w.id
     ) AS ranked
     WHERE ranked.id = workspaces.id
   )
   WHERE removed_at IS NULL AND position IS NOT NULL`,
];

const THREAD_COLUMNS = `id, workspace_id AS workspaceId, title, title_source AS titleSource, client,
  created_by AS createdBy, created_at AS createdAt, updated_at AS updatedAt, position, archived_at AS archivedAt,
  interrupted_at AS interruptedAt, forked_from AS forkedFrom, parent_thread_id AS parentThreadId,
  read_only AS readOnly, depth, tools, ephemeral, harness, swarm_id AS swarmId`;

/** A thread as SQLite returns it: `createdBy`, `forkedFrom` and `tools` are JSON text, `readOnly` and `ephemeral` 0
 * or 1. */
type StoredThread = Omit<
  ThreadRow,
  "createdBy" | "forkedFrom" | "readOnly" | "tools" | "ephemeral" | "harness" | "swarmId"
> & {
  swarmId: string | null;
  harness: string | null;
  createdBy: string;
  forkedFrom: string | null;
  readOnly: number;
  tools: string | null;
  ephemeral: number;
};

// DMN-1775. Only an SQL NULL represents all tools. Never log the JSON or a parser's input excerpt.
const ToolList = decode.arrayOf(decode.where(decode.str, isThreadToolName));
const maxCharacters = 16 * 1024 * 1024;
type Field = "creator" | "fork origin" | "tool list";
function encoded(field: Field, value: object) {
  const text = JSON.stringify(value);
  if (text.length > maxCharacters)
    throw new RpcFailure(
      "limit_reached",
      `The thread's ${field} is too large to reopen. No thread was saved. Shorten it before retrying.`,
      Object.freeze({ field, maxCharacters, characters: text.length }),
    );
  return text;
}
function stored<T extends object>(field: Field, text: string, parse: decode.Decoder<T>): Readonly<T> {
  const characters = typeof text === "string" ? text.length : undefined;
  let reason = characters === undefined ? "expected text" : "outside the size limit";
  if (characters !== undefined && characters <= maxCharacters) {
    try {
      const value: unknown = JSON.parse(text);
      reason = "wrong shape";
      return Object.freeze(parse(value));
    } catch (error) {
      if (error instanceof SyntaxError) reason = "invalid JSON";
      else if (!(error instanceof decode.Invalid)) throw error;
    }
  }
  throw new RpcFailure(
    "internal",
    `A saved thread's ${field} has an unreadable value (${reason}). Thread restoration stopped to preserve its access rules. Restore a compatible backup.`,
    Object.freeze({ field, reason, maxCharacters, characters }),
  );
}

/** The store of one daemon. */
export class Store {
  readonly #db: Database;

  constructor(file: string) {
    this.#db = new Database(file, { create: true, strict: true });
    this.#db.run("PRAGMA journal_mode = WAL");
    this.#db.run("CREATE TABLE IF NOT EXISTS feature_migrations (feature TEXT PRIMARY KEY, applied INTEGER NOT NULL)");
    this.migrate("kernel", KERNEL_MIGRATIONS);
    if (this.#db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'workspaces'").get() !== null) {
      this.migrate("recent_order", RECENT_ORDER_MIGRATIONS);
    }
  }

  /** The database, for the tables of features (created through `migrate`). */
  get db(): Database {
    return this.#db;
  }

  /**
   * Runs the statements of `feature` not run yet, in order, one transaction each. A store further along than the
   * statements given was written by a newer omfp: it is refused untouched (DMN-1720).
   */
  migrate(feature: string, statements: readonly string[]): void {
    const row = this.#db
      .query<{ applied: number }, { feature: string }>(
        "SELECT applied FROM feature_migrations WHERE feature = $feature",
      )
      .get({ feature });
    const record = this.#db.query(
      "INSERT INTO feature_migrations (feature, applied) VALUES ($feature, $applied) " +
        "ON CONFLICT (feature) DO UPDATE SET applied = $applied",
    );
    const applied = row?.applied ?? 0;
    if (applied > statements.length) {
      throw new Error(
        `this omfp is older than its data: \`${feature}\` of the store is at step ${applied}, and this omfp knows ` +
          `${statements.length}; start the omfp that wrote the data, or give this one another data folder (--data)`,
      );
    }
    for (let step = applied; step < statements.length; step++) {
      const statement = statements[step] ?? "";
      this.#db.transaction(() => {
        this.#db.run(statement);
        record.run({ feature, applied: step + 1 });
      })();
    }
  }

  /** The workspace at `path`, recorded now with `id` when it is new. */
  workspace(id: string, path: string, now: number): WorkspaceRow {
    this.#db
      .query("INSERT OR IGNORE INTO workspaces (id, path, created_at) VALUES ($id, $path, $now)")
      .run({ id, path, now });
    const row = this.#db
      .query<WorkspaceRow, { id: string }>(
        `SELECT id, path, created_at AS createdAt, name, position, removed_at AS removedAt
         FROM workspaces WHERE id = $id`,
      )
      .get({ id });
    if (row === null) throw new Error(`workspace ${id} was not stored`);
    return row;
  }

  /** Writes a workspace's mutable fields: name, place, removal. */
  updateWorkspace(row: Pick<WorkspaceRow, "id" | "name" | "position" | "removedAt">): void {
    this.#db
      .query("UPDATE workspaces SET name = $name, position = $position, removed_at = $removedAt WHERE id = $id")
      .run({ id: row.id, name: row.name, position: row.position, removedAt: row.removedAt });
  }

  /** Every thread, oldest first. */
  threads(): ThreadRow[] {
    return this.#db
      .query<StoredThread, []>(`SELECT ${THREAD_COLUMNS} FROM agent_threads ORDER BY created_at, id`)
      .all()
      .map(({ harness, swarmId, ...row }) => ({
        ...(swarmId === null ? {} : { swarmId: ProfileName(swarmId) }),
        ...row,
        ...(harness === null ? {} : { harness: readBinding(harness) }),
        createdBy: stored("creator", row.createdBy, CreatedBy),
        forkedFrom: row.forkedFrom === null ? null : stored("fork origin", row.forkedFrom, ForkOrigin),
        readOnly: row.readOnly !== 0,
        tools: row.tools === null ? null : stored("tool list", row.tools, ToolList),
        ephemeral: row.ephemeral !== 0,
      }));
  }

  insertThread(row: ThreadRow): void {
    this.#db
      .query(
        `INSERT INTO agent_threads (id, workspace_id, title, title_source, client, created_by, created_at, updated_at,
           position, archived_at, interrupted_at, forked_from, parent_thread_id, read_only, depth, tools, ephemeral, harness, swarm_id)
         VALUES ($id, $workspaceId, $title, $titleSource, $client, $createdBy, $createdAt, $updatedAt, $position,
           $archivedAt, $interruptedAt, $forkedFrom, $parentThreadId, $readOnly, $depth, $tools, $ephemeral, $harness, $swarmId)`,
      )
      .run({
        ...row,
        swarmId: row.swarmId ?? null,
        harness: row.harness === undefined ? null : JSON.stringify(row.harness),
        createdBy: encoded("creator", row.createdBy),
        forkedFrom: row.forkedFrom === null ? null : encoded("fork origin", row.forkedFrom),
        readOnly: row.readOnly ? 1 : 0,
        tools: row.tools === null ? null : encoded("tool list", row.tools),
        ephemeral: row.ephemeral ? 1 : 0,
      });
  }

  /** Writes a thread's mutable fields: workspace, title and its source, last use, place, archive, interruption. */
  updateThread(row: ThreadRow): void {
    this.#db
      .query(
        `UPDATE agent_threads SET workspace_id = $workspaceId, title = $title, title_source = $titleSource,
           updated_at = $updatedAt, position = $position, archived_at = $archivedAt, interrupted_at = $interruptedAt
         WHERE id = $id`,
      )
      .run({
        id: row.id,
        workspaceId: row.workspaceId,
        title: row.title,
        titleSource: row.titleSource,
        updatedAt: row.updatedAt,
        position: row.position,
        archivedAt: row.archivedAt,
        interruptedAt: row.interruptedAt,
      });
  }

  deleteThread(id: string): void {
    this.#db.query("DELETE FROM agent_threads WHERE id = $id").run({ id });
  }

  close(): void {
    this.#db.close();
  }
}
