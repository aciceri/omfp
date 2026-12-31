/**
 * Private scratch space for a native turn or ACP connection (DMN-2115, DMN-2117). Each table can spill
 * beyond its page cache to a temporary file. Closing drops it without changing the durable journal.
 */
import { Database } from "bun:sqlite";

export function temporary(table: "ids" | "early") {
  const db = new Database(":memory:");
  try {
    db.run("PRAGMA temp_store = FILE");
    db.run("PRAGMA temp.cache_size = -512");
    db.run(
      table === "ids"
        ? "CREATE TEMP TABLE ids (id TEXT PRIMARY KEY) WITHOUT ROWID"
        : "CREATE TEMP TABLE early (seq INTEGER PRIMARY KEY, frame TEXT NOT NULL)",
    );
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

/** A late duplicate can be older than any RAM window. Keep only the opaque IDs for the turn. */
export class NativeIds {
  #db: Database | undefined;

  has(id: string | number) {
    return this.#db?.query("SELECT 1 FROM ids WHERE id=?").get(JSON.stringify(id)) != null;
  }

  /** Return true only on first observation. JSON distinguishes a numeric request ID from the same text. */
  add(id: string | number) {
    this.#db ??= temporary("ids");
    return this.#db.query("INSERT INTO ids VALUES (?) ON CONFLICT DO NOTHING").run(JSON.stringify(id)).changes === 1;
  }

  close() {
    this.#db?.close();
  }
}
