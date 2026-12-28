/**
 * Exact duplicate detection for one native turn or ACP connection (DMN-2115). A late duplicate can be
 * older than any RAM window. Keep only opaque IDs in a private SQLite temp table. The page cache can
 * spill to a temporary file, discarded on close, without changing the durable transcript or its schema.
 */
import { Database } from "bun:sqlite";

export class NativeIds {
  #db: Database | undefined;

  has(id: string | number) {
    return this.#db?.query("SELECT 1 FROM ids WHERE id=?").get(JSON.stringify(id)) != null;
  }

  /** Return true only on first observation. JSON distinguishes a numeric request ID from the same text. */
  add(id: string | number) {
    if (!this.#db) {
      this.#db = new Database(":memory:");
      this.#db.run("PRAGMA temp_store = FILE");
      this.#db.run("PRAGMA temp.cache_size = -512");
      this.#db.run("CREATE TEMP TABLE ids (id TEXT PRIMARY KEY) WITHOUT ROWID");
    }
    return this.#db.query("INSERT INTO ids VALUES (?) ON CONFLICT DO NOTHING").run(JSON.stringify(id)).changes === 1;
  }

  close() {
    this.#db?.close();
  }
}
