/**
 * The kernel's persistent store: one SQLite file (`bun:sqlite`) in the data directory holding the workspaces the
 * daemon has seen (their first sighting is their `createdAt`) and the threads with their title, placement and times.
 * Thread transcripts are not here: they live in each thread's pi session files.
 */

import { Database } from "bun:sqlite";
import type { TitleSource } from "@omfp/protocol";

/** A stored workspace. */
export interface WorkspaceRow {
  id: string;
  path: string;
  createdAt: number;
}

/** A stored thread. */
export interface ThreadRow {
  id: string;
  workspaceId: string;
  title: string;
  titleSource: TitleSource;
  /** The `system.hello` client name of the connection that created it. */
  client: string | null;
  createdAt: number;
  updatedAt: number;
  /** Its place among the threads of its workspace, from 0. */
  position: number;
}

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS workspaces (
    id TEXT PRIMARY KEY,
    path TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS threads (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    title TEXT NOT NULL,
    title_source TEXT NOT NULL,
    client TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    position INTEGER NOT NULL
  );
`;

const THREAD_COLUMNS = `id, workspace_id AS workspaceId, title, title_source AS titleSource, client,
  created_at AS createdAt, updated_at AS updatedAt, position`;

/** The store of one daemon. */
export class Store {
  readonly #db: Database;

  constructor(file: string) {
    this.#db = new Database(file, { create: true, strict: true });
    this.#db.run("PRAGMA journal_mode = WAL");
    this.#db.run(SCHEMA);
  }

  /** The workspace at `path`, recorded now with `id` when it is new. */
  workspace(id: string, path: string, now: number): WorkspaceRow {
    this.#db
      .query("INSERT OR IGNORE INTO workspaces (id, path, created_at) VALUES ($id, $path, $now)")
      .run({ id, path, now });
    const row = this.#db
      .query<WorkspaceRow, { id: string }>("SELECT id, path, created_at AS createdAt FROM workspaces WHERE id = $id")
      .get({ id });
    if (row === null) throw new Error(`workspace ${id} was not stored`);
    return row;
  }

  /** Every thread, oldest first. */
  threads(): ThreadRow[] {
    return this.#db.query<ThreadRow, []>(`SELECT ${THREAD_COLUMNS} FROM threads ORDER BY created_at, id`).all();
  }

  insertThread(row: ThreadRow): void {
    this.#db
      .query(
        `INSERT INTO threads (id, workspace_id, title, title_source, client, created_at, updated_at, position)
         VALUES ($id, $workspaceId, $title, $titleSource, $client, $createdAt, $updatedAt, $position)`,
      )
      .run({ ...row });
  }

  touchThread(id: string, updatedAt: number): void {
    this.#db.query("UPDATE threads SET updated_at = $updatedAt WHERE id = $id").run({ id, updatedAt });
  }

  /** Names a thread still untitled with a placeholder; returns whether it was untitled (a title set meanwhile wins). */
  namePlaceholder(id: string, title: string): boolean {
    const { changes } = this.#db
      .query("UPDATE threads SET title = $title WHERE id = $id AND title_source = 'placeholder' AND title = ''")
      .run({ id, title });
    return changes > 0;
  }

  deleteThread(id: string): void {
    this.#db.query("DELETE FROM threads WHERE id = $id").run({ id });
  }

  close(): void {
    this.#db.close();
  }
}
