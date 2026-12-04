/**
 * The worker of the SQLite reader (`sqlite.ts`): one read of one database, opened read-only (`bun:sqlite`'s
 * `readonly`, then `PRAGMA query_only`), so no statement can change it; queries other than one SELECT, WITH or VALUES
 * are refused before they run. It answers the schema, a table's rows or a query's, as text; the reader terminates it
 * when the read is cancelled or late, which stops a long query. Integers come as `bigint`, so 64-bit values stay exact.
 */

import { Database } from "bun:sqlite";
import { closeSync, openSync, readSync } from "node:fs";
import { checkQuery } from "./sqlite-query.ts";

/** What the reader asks. */
export interface SqliteRequest {
  path: string;
  /** A table or view name, or a query; absent for the schema. */
  selector?: string;
  /** The first row shown (1-based) and how many. */
  offset: number;
  limit: number;
  /** The longest cell shown, in characters. */
  maxCellChars: number;
}

/** What the worker answers. */
export type SqliteReply = { text: string } | { error: string };

declare const self: Worker;

self.onmessage = (event: MessageEvent<SqliteRequest>) => {
  let reply: SqliteReply;
  try {
    reply = { text: answer(event.data) };
  } catch (error) {
    reply = { error: error instanceof Error ? error.message : String(error) };
  }
  postMessage(reply);
};

const MAGIC = "SQLite format 3\0";

/** Throws unless the file at `path` starts as a SQLite database does (an empty file is an empty database). */
function checkMagic(path: string): void {
  const file = openSync(path, "r");
  try {
    const header = Buffer.alloc(MAGIC.length);
    const read = readSync(file, header, 0, header.length, 0);
    if (read === 0) return;
    if (header.subarray(0, read).toString("latin1") !== MAGIC) {
      throw new Error(`${path} is not a SQLite database; read it with raw: true`);
    }
  } finally {
    closeSync(file);
  }
}

function answer(request: SqliteRequest): string {
  checkMagic(request.path);
  const db = new Database(request.path, { readonly: true, safeIntegers: true });
  try {
    db.exec("PRAGMA query_only = ON");
    const selector = request.selector?.trim();
    if (selector === undefined || selector === "") return schema(db, request.path);
    const table = tableNamed(db, selector);
    if (table !== undefined) return rows(db, `SELECT * FROM ${quote(table)}`, request, `${table}`);
    return rows(db, `SELECT * FROM (${checkQuery(selector)}\n)`, request, "the query");
  } finally {
    db.close();
  }
}

/** The database's tables, views, indexes and triggers with their SQL. */
function schema(db: Database, path: string): string {
  const entries = db
    .query<{ type: string; name: string; sql: string | null }, []>(
      // `_` is a wildcard in LIKE: compare SQLite's own `sqlite_` prefix literally.
      "SELECT type, name, sql FROM sqlite_schema WHERE substr(name, 1, 7) <> 'sqlite_' " +
        "ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'view' THEN 1 WHEN 'index' THEN 2 ELSE 3 END, name",
    )
    .all();
  const count = (type: string) => entries.filter((entry) => entry.type === type).length;
  const counts = ["table", "view", "index", "trigger"]
    .map((type) => [type, count(type)] as const)
    .filter(([, n]) => n > 0)
    .map(([type, n]) => `${n} ${type === "index" && n !== 1 ? "indexes" : n === 1 ? type : `${type}s`}`);
  const head =
    `${path}: SQLite, ${counts.length === 0 ? "empty" : counts.join(", ")}. ` +
    "Read `<file>:<table>` for a table's rows or `<file>:SELECT …` for a query's.";
  const statements = entries.map((entry) => `${entry.sql ?? `-- ${entry.type} ${entry.name}`};`);
  return [head, "", ...statements].join("\n");
}

/** The table or view named `selector` (any case), else `undefined`. */
function tableNamed(db: Database, selector: string): string | undefined {
  const unquoted = /^"(.*)"$/.exec(selector)?.[1]?.replaceAll('""', '"') ?? selector;
  const row = db
    .query<{ name: string }, [string]>(
      "SELECT name FROM sqlite_schema WHERE type IN ('table', 'view') AND name = ?1 COLLATE NOCASE",
    )
    .get(unquoted);
  return row?.name;
}

/** `name` as a quoted identifier. */
function quote(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

/** One page of the rows of `sql` as a Markdown table, saying how to read on. */
function rows(db: Database, sql: string, request: SqliteRequest, what: string): string {
  const statement = db.query(`${sql} LIMIT ?1 OFFSET ?2`);
  const start = Math.max(1, Math.floor(request.offset));
  const limit = Math.max(1, Math.floor(request.limit));
  const values = statement.values(limit + 1, start - 1) as unknown[][];
  const columns = statement.columnNames;
  const shown = values.slice(0, limit);
  if (shown.length === 0) {
    return start === 1 ? `${what}: no rows (columns: ${columns.join(", ")})` : `${what}: no rows from ${start} on`;
  }
  /** `text` safe inside a Markdown table cell: backslashes, pipes and newlines escaped. */
  const escaped = (text: string) => text.replaceAll("\\", "\\\\").replaceAll("|", "\\|").replaceAll("\n", "\\n");
  const cell = (value: unknown): string => {
    if (value === null) return "NULL";
    if (value instanceof Uint8Array) return `<blob ${value.length} bytes>`;
    const text = escaped(String(value));
    return text.length > request.maxCellChars ? `${text.slice(0, request.maxCellChars)}…` : text;
  };
  const end = start + shown.length - 1;
  const more =
    values.length > limit
      ? `[rows ${start}-${end}; read on with offset ${end + 1}]`
      : `[rows ${start}-${end}, the last]`;
  return [
    `| ${columns.map(escaped).join(" | ")} |`,
    `| ${columns.map(() => "---").join(" | ")} |`,
    ...shown.map((row) => `| ${row.map(cell).join(" | ")} |`),
    "",
    more,
  ].join("\n");
}
