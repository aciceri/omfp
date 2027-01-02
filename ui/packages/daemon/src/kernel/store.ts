/**
 * The kernel's persistent store: one SQLite file (`bun:sqlite`) in the data directory holding the workspaces the
 * daemon has seen (their first sighting is their `createdAt`) and the threads with their title, provenance, placement
 * and times. Thread transcripts are not here: they live in each thread's pi session files.
 *
 * Features keep their own tables in the same file: `migrate(feature, statements)` runs, in order, the statements of
 * `feature` it has not run yet (one transaction each, counted in `feature_migrations`), so a feature appends statements
 * and never edits one that shipped. The kernel's own tables are the feature `kernel`. The store is given the
 * statements of every feature when it opens, and refuses data a newer omfp wrote before its first write (DMN-1722).
 */

import { Database } from "bun:sqlite";
import type { CreatedBy, ForkOrigin, TitleSource } from "@omfp/protocol";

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
  id: string;
  workspaceId: string;
  title: string;
  titleSource: TitleSource;
  /** The `system.hello` client name of the connection that created it, or the agent's or job's name. */
  client: string | null;
  createdBy: CreatedBy;
  createdAt: number;
  updatedAt: number;
  /** Its place among the threads of its workspace, from 0. */
  position: number;
  /** When it was archived (PRT-231); `null` while it is not. */
  archivedAt: number | null;
  /** When a daemon stop, exit or crash interrupted its turn (PRT-229); `null` otherwise. */
  interruptedAt: number | null;
  /** The thread it was forked from (`threads.fork`); `null` for a thread that is no fork. */
  forkedFrom: ForkOrigin | null;
  /** The thread whose agent started it as its child (AGT-420); `null` for a thread without a parent. */
  parentThreadId: string | null;
  /** A child windows may show but not send anything (AGT-421); always `false` without a parent. */
  readOnly: boolean;
  /** Its parents up to a thread without one: 0 without a parent (AGT-420). */
  depth: number;
  /** Its tool list (AGT-500): the only tools its agent has; `null` for every tool. Fixed when it is created. */
  tools: string[] | null;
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
];

const THREAD_COLUMNS = `id, workspace_id AS workspaceId, title, title_source AS titleSource, client,
  created_by AS createdBy, created_at AS createdAt, updated_at AS updatedAt, position, archived_at AS archivedAt,
  interrupted_at AS interruptedAt, forked_from AS forkedFrom, parent_thread_id AS parentThreadId,
  read_only AS readOnly, depth, tools, ephemeral`;

/** A thread as SQLite returns it: `createdBy`, `forkedFrom` and `tools` are JSON text, `readOnly` and `ephemeral` 0
 * or 1. */
type StoredThread = Omit<ThreadRow, "createdBy" | "forkedFrom" | "readOnly" | "tools" | "ephemeral"> & {
  createdBy: string;
  forkedFrom: string | null;
  readOnly: number;
  tools: string | null;
  ephemeral: number;
};

/** Lists of statements by the feature they belong to. */
export type Migrations = Readonly<Record<string, readonly string[]>>;

/** Throws when `feature` is at a later step than this omfp `knows` (DMN-1722). */
function checkStep(feature: string, applied: number, knows: number): void {
  if (applied <= knows) return;
  throw new Error(
    `this omfp is older than its data: \`${feature}\` of the store is at step ${applied}, and this omfp knows ` +
      `${knows}; start the omfp that wrote the data, or give this one another data folder (--data)`,
  );
}

/**
 * Checks every step recorded in `db` against what this omfp knows, reading only. A feature it does not know at all
 * says nothing about which omfp is newer: an older one may have left it, since removed.
 */
function checkSteps(db: Database, known: Migrations): void {
  if (db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'feature_migrations'").get() === null)
    return;
  for (const { feature, applied } of db
    .query<{ feature: string; applied: number }, []>("SELECT feature, applied FROM feature_migrations")
    .all()) {
    const statements = Object.hasOwn(known, feature) ? known[feature] : undefined;
    if (statements !== undefined) checkStep(feature, applied, statements.length);
  }
}

/** The store of one daemon. */
export class Store {
  readonly #db: Database;

  /** Opens the store in `file`; `features`: the statements of every feature that will `migrate`. */
  constructor(file: string, features: Migrations = {}) {
    this.#db = new Database(file, { create: true, strict: true });
    try {
      checkSteps(this.#db, { ...features, kernel: KERNEL_MIGRATIONS });
    } catch (error) {
      this.#db.close();
      throw error;
    }
    this.#db.run("PRAGMA journal_mode = WAL");
    this.#db.run("CREATE TABLE IF NOT EXISTS feature_migrations (feature TEXT PRIMARY KEY, applied INTEGER NOT NULL)");
    this.migrate("kernel", KERNEL_MIGRATIONS);
  }

  /** The database, for the tables of features (created through `migrate`). */
  get db(): Database {
    return this.#db;
  }

  /**
   * Runs the statements of `feature` not run yet, in order, one transaction each. The steps of declared features were
   * compared when the store opened; those of one that did not declare its statements are here (DMN-1722).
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
    checkStep(feature, applied, statements.length);
    for (let step = applied; step < statements.length; step++) {
      const statement = statements[step] ?? "";
      this.#db.transaction(() => {
        this.#db.run(statement);
        record.run({ feature, applied: step + 1 });
      })();
    }
  }

  /** Names already assigned to workspaces, including ones only the user host can discover (DMN-1714). */
  workspaceNames(): Set<string> {
    const rows = this.#db
      .query<{ name: string }, []>("SELECT name FROM workspaces WHERE name IS NOT NULL AND removed_at IS NULL")
      .all();
    return new Set(rows.map(({ name }) => name));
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
      .query<StoredThread, []>(`SELECT ${THREAD_COLUMNS} FROM threads ORDER BY created_at, id`)
      .all()
      .map((row) => ({
        ...row,
        createdBy: JSON.parse(row.createdBy) as CreatedBy,
        forkedFrom: row.forkedFrom === null ? null : (JSON.parse(row.forkedFrom) as ForkOrigin),
        readOnly: row.readOnly !== 0,
        tools: row.tools === null ? null : (JSON.parse(row.tools) as string[]),
        ephemeral: row.ephemeral !== 0,
      }));
  }

  insertThread(row: ThreadRow): void {
    this.#db
      .query(
        `INSERT INTO threads (id, workspace_id, title, title_source, client, created_by, created_at, updated_at,
           position, archived_at, interrupted_at, forked_from, parent_thread_id, read_only, depth, tools, ephemeral)
         VALUES ($id, $workspaceId, $title, $titleSource, $client, $createdBy, $createdAt, $updatedAt, $position,
           $archivedAt, $interruptedAt, $forkedFrom, $parentThreadId, $readOnly, $depth, $tools, $ephemeral)`,
      )
      .run({
        ...row,
        createdBy: JSON.stringify(row.createdBy),
        forkedFrom: row.forkedFrom === null ? null : JSON.stringify(row.forkedFrom),
        readOnly: row.readOnly ? 1 : 0,
        tools: row.tools === null ? null : JSON.stringify(row.tools),
        ephemeral: row.ephemeral ? 1 : 0,
      });
  }

  /** Writes a thread's mutable fields: workspace, title and its source, last use, place, archive, interruption. */
  updateThread(row: ThreadRow): void {
    this.#db
      .query(
        `UPDATE threads SET workspace_id = $workspaceId, title = $title, title_source = $titleSource,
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
    this.#db.query("DELETE FROM threads WHERE id = $id").run({ id });
  }

  close(): void {
    this.#db.close();
  }
}
