/**
 * Persistent SQLite FTS5 full-text search index for threads (DMN-076, DMN-1188, DMN-2112): lives in its own SQLite
 * database (`search-index.sqlite` in the data directory) opened and maintained off the kernel inside the search
 * worker. Indexes user and assistant message text from both Pi session files (`*.jsonl`) and native thread journals
 * (`native.sqlite`), plus thread titles and workspace names, skipping unchanged threads by file fingerprint and
 * pruning deleted threads.
 */

import { Database } from "bun:sqlite";
import { mkdirSync, unlinkSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { entries, extractMessageTexts, type SearchHit, type SearchThread, snippet, snippetFolded } from "./search.ts";

/** File name of the persistent search index inside the daemon's data directory. */
export const INDEX_FILENAME = "search-index.sqlite";

const SCHEMA_VERSION = "2";
/** Maximum length of one trigram probe; longer needles probe both prefix and suffix. */
const TRIGRAM_PROBE_CHARS = 64;
/** Retries when concurrent search workers contend briefly on the WAL write lock. */
const WRITE_RETRIES = 6;

/** Stat snapshot of a thread's session files for incremental index skip. */
export interface ThreadFingerprint {
  readonly fingerprint: string;
  readonly modified: number;
  readonly jsonlFiles: readonly string[];
  readonly nativeDb: string | undefined;
}

/** Splits a trimmed, lowercased query into quoted phrases and bare whitespace terms. */
export function parseSearchTerms(needle: string): string[] {
  const terms: string[] = [];
  const seen = new Set<string>();
  for (const match of needle.matchAll(/"([^"]+)"|(\S+)/g)) {
    const raw = (match[1] ?? match[2] ?? "").trim();
    if (raw === "" || seen.has(raw)) continue;
    seen.add(raw);
    terms.push(raw);
  }
  return terms;
}

/** Computes a cheap stat-based fingerprint of all Pi (`*.jsonl`) and native (`native.sqlite`) session files. */
export async function fingerprintThread(thread: SearchThread): Promise<ThreadFingerprint> {
  const names = await readdir(thread.sessionDir).catch(() => [] as string[]);
  const jsonlNames = names.filter((name) => name.endsWith(".jsonl")).sort();
  const hasNative = names.includes("native.sqlite");
  const candidates = [
    ...jsonlNames,
    ...(hasNative ? ["native.sqlite"] : []),
    ...(names.includes("native.sqlite-wal") ? ["native.sqlite-wal"] : []),
  ];
  const stats = await Promise.all(
    candidates.map(async (name) => {
      const path = join(thread.sessionDir, name);
      const info = await stat(path).catch(() => undefined);
      return info?.isFile() === true ? { name, path, size: info.size, mtimeMs: info.mtimeMs } : undefined;
    }),
  );
  const files = stats.filter((item) => item !== undefined);
  let maxFileModified = 0;
  const jsonlFiles: string[] = [];
  let nativeDb: string | undefined;
  const parts: string[] = [thread.title, thread.workspaceName];
  for (const file of files) {
    if (file.name.endsWith(".jsonl")) {
      jsonlFiles.push(file.path);
      maxFileModified = Math.max(maxFileModified, file.mtimeMs);
    } else if (file.name === "native.sqlite") {
      nativeDb = file.path;
      maxFileModified = Math.max(maxFileModified, file.mtimeMs);
    } else if (file.name === "native.sqlite-wal") {
      maxFileModified = Math.max(maxFileModified, file.mtimeMs);
    }
    parts.push(`${file.name}:${file.size}:${Math.trunc(file.mtimeMs)}`);
  }
  const modified = Math.max(maxFileModified, thread.updatedAt);
  return { fingerprint: parts.join("\0"), modified, jsonlFiles, nativeDb };
}

/**
 * Search returns one snippet per thread. Keep the first occurrence of each exact text in reading order.
 * Replayed blocks cannot improve a match or win a tie. Indexing them repeatedly can hold the SQLite
 * writer for the duration of a search. Preserve spelling, case and every original journal entry.
 */
export async function readThreadTexts(
  jsonlFiles: readonly string[],
  nativeDb: string | undefined,
): Promise<readonly string[]> {
  const texts = new Set<string>();
  for (const file of jsonlFiles) {
    for await (const entry of entries(file)) {
      if (entry.type !== "message" || typeof entry.message !== "object" || entry.message === null) continue;
      for (const text of extractMessageTexts(entry.message as Record<string, unknown>)) {
        if (text !== "") texts.add(text);
      }
    }
  }
  if (nativeDb !== undefined) {
    readNativeTexts(nativeDb, texts);
  }
  return Object.freeze([...texts]);
}

/** Reads user and assistant text blocks from `<sessionDir>/native.sqlite` (`messages` table), if readable. */
function readNativeTexts(file: string, out: Set<string>): void {
  let db: Database | undefined;
  try {
    db = new Database(file, { readonly: true, strict: true });
    db.run("PRAGMA busy_timeout = 1000");
    const hasTable = db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'messages'").get();
    if (hasTable === null) return;
    const rows = db.query<{ message: string }, []>("SELECT message FROM messages ORDER BY seq").all();
    for (const row of rows) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(row.message);
      } catch {
        continue;
      }
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) continue;
      for (const text of extractMessageTexts(parsed as Record<string, unknown>)) {
        if (text !== "") out.add(text);
      }
    }
  } catch {
    // Missing, unreadable, or mid-creation native journal: skip without failing the search.
  } finally {
    db?.close();
  }
}

/**
 * Matches one thread's conversation texts (plus title/workspace for multi-term queries) against `needle` and `terms`.
 * Returns a snippet from the conversation text, or `undefined` if the thread does not match.
 * Always requires at least one match in the conversation texts (DMN-076).
 */
export function matchThreadTexts(
  texts: readonly string[],
  title: string,
  workspaceName: string,
  needle: string,
  terms: readonly string[],
): string | undefined {
  if (texts.length === 0) return undefined;
  const exactNeedle = terms.length === 1 ? (terms[0] ?? needle) : needle;
  // 1. Exact substring match (case-insensitive) of the whole query.
  for (const text of texts) {
    const found = snippet(text, exactNeedle);
    if (found !== undefined) return found;
  }
  // 2. Single-term diacritic-folded fallback (e.g. "resume" matches "Résumé").
  if (terms.length <= 1) {
    for (const text of texts) {
      const found = snippetFolded(text, exactNeedle);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  // 3. Multi-term full-text match: every term must match in messages, title, or workspace; at least one in messages.
  const metaLower = `${title}\n${workspaceName}`.toLowerCase();
  const metaFolded = fold(metaLower);
  const termInMessages = new Set<string>();
  let bestText: string | undefined;
  let bestTerm: string | undefined;
  let bestScore = 0;

  for (const text of texts) {
    const textLower = text.toLowerCase();
    let textFolded: string | undefined;
    let count = 0;
    let firstTerm: string | undefined;
    for (const term of terms) {
      const termFolded = fold(term);
      let matched = textLower.includes(term);
      if (!matched && termFolded !== "") {
        textFolded ??= fold(textLower);
        matched = textFolded.includes(termFolded);
      }
      if (matched) {
        termInMessages.add(term);
        count++;
        firstTerm ??= term;
      }
    }
    if (count > bestScore && firstTerm !== undefined) {
      bestScore = count;
      bestText = text;
      bestTerm = firstTerm;
    }
  }
  if (termInMessages.size === 0 || bestText === undefined || bestTerm === undefined) return undefined;
  for (const term of terms) {
    if (termInMessages.has(term)) continue;
    const termFolded = fold(term);
    if (!metaLower.includes(term) && (termFolded === "" || !metaFolded.includes(termFolded))) {
      return undefined;
    }
  }
  return snippet(bestText, bestTerm) ?? snippetFolded(bestText, bestTerm);
}

/** NFKD-lowercased string without diacritics, for tolerant full-text matching. */
function fold(text: string): string {
  return text
    .normalize("NFKD")
    .toLowerCase()
    .replace(/\p{Mark}+/gu, "");
}

/** Escapes a phrase for SQLite FTS5 double-quoted literal syntax. */
function ftsLiteral(text: string): string {
  return `"${text.replaceAll('"', '""')}"`;
}

/** Builds a trigram FTS5 query string for a substring of at least 3 characters. */
function trigramMatchExpr(sub: string): string {
  const chars = [...sub];
  if (chars.length <= TRIGRAM_PROBE_CHARS) return ftsLiteral(sub);
  const prefix = chars.slice(0, TRIGRAM_PROBE_CHARS).join("");
  const suffix = chars.slice(-TRIGRAM_PROBE_CHARS).join("");
  return `${ftsLiteral(prefix)} ${ftsLiteral(suffix)}`;
}

/** Extracts unicode61 word tokens for prefix matching in `messages_fts` / `threads_fts`. */
function wordTokens(text: string): string[] {
  return [...text.matchAll(/[\p{L}\p{N}]+/gu)].map((m) => m[0]);
}

/** Builds a unicode61 prefix-AND FTS5 query from `text`, or `undefined` if no word tokens exist. */
function unicodePrefixExpr(text: string): string | undefined {
  const tokens = wordTokens(text);
  if (tokens.length === 0) return undefined;
  return tokens.map((token) => `${ftsLiteral(token)}*`).join(" ");
}

/** Runs a synchronous SQLite write with bounded backoff on transient WAL `SQLITE_BUSY` contention. */
function runWithBusyRetry<T>(fn: () => T): T {
  for (let attempt = 0; ; attempt++) {
    try {
      return fn();
    } catch (error) {
      const code = typeof error === "object" && error !== null && "code" in error ? String(error.code) : "";
      const msg = error instanceof Error ? error.message : String(error);
      if (attempt < WRITE_RETRIES && (code === "SQLITE_BUSY" || /SQLITE_BUSY|database is locked/i.test(msg))) {
        Bun.sleepSync(15 * (attempt + 1));
        continue;
      }
      throw error;
    }
  }
}

function unlinkQuiet(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // Ignore missing files.
  }
}

function initDatabase(dbPath: string): Database {
  mkdirSync(dirname(dbPath), { recursive: true });
  const open = () => {
    const db = new Database(dbPath, { create: true, strict: true });
    try {
      db.run("PRAGMA busy_timeout = 5000");
      runWithBusyRetry(() => db.run("PRAGMA journal_mode = WAL"));
      runWithBusyRetry(() => db.run("PRAGMA synchronous = NORMAL"));
      return db;
    } catch (error) {
      db.close();
      throw error;
    }
  };
  let db: Database;
  try {
    db = open();
    ensureSchema(db);
  } catch (error) {
    const code = typeof error === "object" && error !== null && "code" in error ? String(error.code) : "";
    const msg = error instanceof Error ? error.message : String(error);
    if (
      code !== "SQLITE_CORRUPT" &&
      code !== "SQLITE_NOTADB" &&
      !/SQLITE_CORRUPT|SQLITE_NOTADB|malformed|not a database/i.test(msg)
    ) {
      throw error;
    }
    unlinkQuiet(dbPath);
    unlinkQuiet(`${dbPath}-wal`);
    unlinkQuiet(`${dbPath}-shm`);
    db = open();
    ensureSchema(db);
  }
  return db;
}

function ensureSchema(db: Database): void {
  runWithBusyRetry(() => {
    const hasMeta = db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'").get() !== null;
    if (hasMeta) {
      const version = db
        .query<{ value: string }, []>("SELECT value FROM meta WHERE key = 'schema_version'")
        .get()?.value;
      if (version === SCHEMA_VERSION) return;
    }
    db.transaction(() => {
      db.run("DROP TABLE IF EXISTS messages_fts");
      db.run("DROP TABLE IF EXISTS messages_trigram");
      db.run("DROP TABLE IF EXISTS threads_fts");
      db.run("DROP TABLE IF EXISTS indexed_messages");
      db.run("DROP TABLE IF EXISTS indexed_threads");
      db.run("DROP TABLE IF EXISTS meta");
      db.run("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
      db.run(
        `CREATE TABLE indexed_threads (
          thread_id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          workspace_name TEXT NOT NULL,
          fingerprint TEXT NOT NULL,
          modified INTEGER NOT NULL
        )`,
      );
      db.run(
        `CREATE TABLE indexed_messages (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          thread_id TEXT NOT NULL,
          seq INTEGER NOT NULL,
          text TEXT NOT NULL
        )`,
      );
      db.run("CREATE INDEX idx_indexed_messages_thread ON indexed_messages(thread_id, seq)");
      db.run(
        `CREATE VIRTUAL TABLE messages_fts USING fts5(
          text,
          content='indexed_messages',
          content_rowid='id',
          tokenize='unicode61 remove_diacritics 2'
        )`,
      );
      db.run(
        `CREATE VIRTUAL TABLE messages_trigram USING fts5(
          text,
          content='indexed_messages',
          content_rowid='id',
          tokenize='trigram'
        )`,
      );
      db.run(
        `CREATE VIRTUAL TABLE threads_fts USING fts5(
          thread_id UNINDEXED,
          title,
          workspace_name,
          tokenize='unicode61 remove_diacritics 2'
        )`,
      );
      db.query("INSERT INTO meta (key, value) VALUES ('schema_version', $version)").run({ version: SCHEMA_VERSION });
    }).immediate();
  });
}

/** Persistent SQLite FTS5 chat search index (used inside a search worker). */
export class SearchIndex {
  readonly #db: Database;

  constructor(dbPath: string) {
    this.#db = initDatabase(dbPath);
  }

  /** Reads stored fingerprints for all indexed threads. */
  storedThreads(): Map<string, { fingerprint: string; modified: number }> {
    const rows = this.#db
      .query<{ thread_id: string; fingerprint: string; modified: number }, []>(
        "SELECT thread_id, fingerprint, modified FROM indexed_threads",
      )
      .all();
    return new Map(rows.map((row) => [row.thread_id, { fingerprint: row.fingerprint, modified: row.modified }]));
  }

  /** Removes threads no longer present in `liveIds`. */
  prune(liveIds: ReadonlySet<string>): void {
    const existing = this.#db.query<{ thread_id: string }, []>("SELECT thread_id FROM indexed_threads").all();
    const stale = existing.map((r) => r.thread_id).filter((id) => !liveIds.has(id));
    if (stale.length === 0) return;
    runWithBusyRetry(() => {
      this.#db
        .transaction(() => {
          for (const threadId of stale) this.#deleteThreadInTx(threadId);
        })
        .immediate();
    });
  }

  /** Updates the `modified` timestamp of an already-fresh thread when its `updatedAt` moved forward. */
  touchModified(threadId: string, modified: number): void {
    runWithBusyRetry(() => {
      this.#db
        .query("UPDATE indexed_threads SET modified = $modified WHERE thread_id = $threadId")
        .run({ threadId, modified });
    });
  }

  /** Replaces all indexed rows for `thread` in one atomic `BEGIN IMMEDIATE` transaction. */
  upsertThread(thread: SearchThread, fingerprint: string, modified: number, texts: readonly string[]): void {
    runWithBusyRetry(() => {
      this.#db
        .transaction(() => {
          const current = this.#db
            .query<{ fingerprint: string; modified: number }, { threadId: string }>(
              "SELECT fingerprint, modified FROM indexed_threads WHERE thread_id = $threadId",
            )
            .get({ threadId: thread.threadId });
          if (current !== null && current.fingerprint === fingerprint) {
            if (current.modified !== modified) {
              this.#db
                .query("UPDATE indexed_threads SET modified = $modified WHERE thread_id = $threadId")
                .run({ threadId: thread.threadId, modified });
            }
            return;
          }
          this.#deleteThreadInTx(thread.threadId);
          this.#db
            .query(
              `INSERT INTO indexed_threads (thread_id, title, workspace_name, fingerprint, modified)
               VALUES ($threadId, $title, $workspaceName, $fingerprint, $modified)`,
            )
            .run({
              threadId: thread.threadId,
              title: thread.title,
              workspaceName: thread.workspaceName,
              fingerprint,
              modified,
            });
          this.#db
            .query(
              "INSERT INTO threads_fts (thread_id, title, workspace_name) VALUES ($threadId, $title, $workspaceName)",
            )
            .run({ threadId: thread.threadId, title: thread.title, workspaceName: thread.workspaceName });
          const insertMessage = this.#db.query(
            "INSERT INTO indexed_messages (thread_id, seq, text) VALUES ($threadId, $seq, $text)",
          );
          const insertFts = this.#db.query("INSERT INTO messages_fts (rowid, text) VALUES ($id, $text)");
          const insertTrigram = this.#db.query("INSERT INTO messages_trigram (rowid, text) VALUES ($id, $text)");
          for (let seq = 0; seq < texts.length; seq++) {
            const text = texts[seq];
            if (text === undefined || text === "") continue;
            const id = insertMessage.run({ threadId: thread.threadId, seq, text }).lastInsertRowid;
            insertFts.run({ id, text });
            insertTrigram.run({ id, text });
          }
        })
        .immediate();
    });
  }

  /**
   * Queries already-indexed (`fresh`) threads for `needle` and `terms` using SQLite FTS5 (`messages_trigram`,
   * `messages_fts`, `threads_fts`), verifying every candidate with linear snippet matching.
   */
  queryFresh(freshModified: ReadonlyMap<string, number>, needle: string, terms: readonly string[]): SearchHit[] {
    if (freshModified.size === 0) return [];
    const hits = new Map<string, SearchHit>();
    const exactNeedle = terms.length === 1 ? (terms[0] ?? needle) : needle;
    const exactChars = [...exactNeedle].length;

    // Path 1: Exact substring match via trigram FTS5 (for >= 3 chars) or indexed scan (for 2 chars).
    const recordExact = (rows: readonly { thread_id: string; text: string }[]) => {
      for (const row of rows) {
        if (hits.has(row.thread_id)) continue;
        const modified = freshModified.get(row.thread_id);
        if (modified === undefined) continue;
        const found = snippet(row.text, exactNeedle);
        if (found !== undefined) {
          hits.set(row.thread_id, { threadId: row.thread_id, snippet: found, modified });
        }
      }
    };

    if (exactChars >= 3) {
      const expr = trigramMatchExpr(exactNeedle);
      const rows = this.#safeQuery<{ thread_id: string; text: string }>(
        `SELECT m.thread_id, m.text
         FROM messages_trigram f
         JOIN indexed_messages m ON m.id = f.rowid
         WHERE messages_trigram MATCH $expr
         ORDER BY m.seq ASC`,
        { expr },
      );
      recordExact(rows);
    } else {
      // 2-character queries cannot use trigram; SQLite's instr(lower(text), needle) scans indexed rows in C.
      const rows = this.#db
        .query<{ thread_id: string; text: string }, { needle: string }>(
          `SELECT thread_id, text
           FROM indexed_messages
           WHERE instr(lower(text), $needle) > 0
           ORDER BY seq ASC`,
        )
        .all({ needle: exactNeedle });
      recordExact(rows);
    }

    // Path 2: Unicode61 / diacritic-tolerant fallback for single-term queries (e.g. "resume" -> "Résumé", or "İ").
    if (terms.length <= 1) {
      const expr = unicodePrefixExpr(exactNeedle);
      if (expr !== undefined) {
        const rows = this.#safeQuery<{ thread_id: string; text: string }>(
          `SELECT m.thread_id, m.text
           FROM messages_fts f
           JOIN indexed_messages m ON m.id = f.rowid
           WHERE messages_fts MATCH $expr
           ORDER BY m.seq ASC`,
          { expr },
        );
        for (const row of rows) {
          if (hits.has(row.thread_id)) continue;
          const modified = freshModified.get(row.thread_id);
          if (modified === undefined) continue;
          const found = snippet(row.text, exactNeedle) ?? snippetFolded(row.text, exactNeedle);
          if (found !== undefined) {
            hits.set(row.thread_id, { threadId: row.thread_id, snippet: found, modified });
          }
        }
      }
      return [...hits.values()];
    }

    // Path 3: Multi-term full-text match across messages, title, and workspace name (at least one term in messages).
    const msgSets: Set<string>[] = [];
    const anySets: Set<string>[] = [];
    for (const term of terms) {
      const msgMatches = this.#threadsMatchingMessageTerm(term, freshModified);
      const metaMatches = this.#threadsMatchingMetaTerm(term, freshModified);
      msgSets.push(msgMatches);
      const combined = new Set(msgMatches);
      for (const id of metaMatches) combined.add(id);
      if (combined.size === 0) return [...hits.values()];
      anySets.push(combined);
    }

    // Intersect `anySets` starting from the smallest set for speed.
    anySets.sort((a, b) => a.size - b.size);
    const [smallest, ...rest] = anySets;
    if (smallest === undefined) return [...hits.values()];
    const candidates: string[] = [];
    for (const id of smallest) {
      if (hits.has(id)) continue;
      if (!rest.every((set) => set.has(id))) continue;
      // DMN-076: at least one query term must match in conversation messages.
      if (!msgSets.some((set) => set.has(id))) continue;
      candidates.push(id);
    }

    const loadMeta = this.#db.query<{ title: string; workspace_name: string }, { threadId: string }>(
      "SELECT title, workspace_name FROM indexed_threads WHERE thread_id = $threadId",
    );
    const loadMessages = this.#db.query<{ text: string }, { threadId: string }>(
      "SELECT text FROM indexed_messages WHERE thread_id = $threadId ORDER BY seq ASC",
    );
    for (const threadId of candidates) {
      const modified = freshModified.get(threadId);
      if (modified === undefined) continue;
      const meta = loadMeta.get({ threadId });
      if (meta === null) continue;
      const texts = loadMessages.all({ threadId }).map((row) => row.text);
      const found = matchThreadTexts(texts, meta.title, meta.workspace_name, needle, terms);
      if (found !== undefined) {
        hits.set(threadId, { threadId, snippet: found, modified });
      }
    }

    return [...hits.values()];
  }

  close(): void {
    this.#db.close();
  }

  #deleteThreadInTx(threadId: string): void {
    const existing = this.#db
      .query<{ id: number; text: string }, { threadId: string }>(
        "SELECT id, text FROM indexed_messages WHERE thread_id = $threadId",
      )
      .all({ threadId });
    if (existing.length > 0) {
      const delFts = this.#db.query(
        "INSERT INTO messages_fts (messages_fts, rowid, text) VALUES ('delete', $id, $text)",
      );
      const delTri = this.#db.query(
        "INSERT INTO messages_trigram (messages_trigram, rowid, text) VALUES ('delete', $id, $text)",
      );
      for (const row of existing) {
        delFts.run({ id: row.id, text: row.text });
        delTri.run({ id: row.id, text: row.text });
      }
      this.#db.query("DELETE FROM indexed_messages WHERE thread_id = $threadId").run({ threadId });
    }
    this.#db.query("DELETE FROM threads_fts WHERE thread_id = $threadId").run({ threadId });
    this.#db.query("DELETE FROM indexed_threads WHERE thread_id = $threadId").run({ threadId });
  }

  #threadsMatchingMessageTerm(term: string, allowed: ReadonlyMap<string, number>): Set<string> {
    const result = new Set<string>();
    const expr = unicodePrefixExpr(term);
    if (expr !== undefined) {
      const rows = this.#safeQuery<{ thread_id: string }>(
        `SELECT DISTINCT m.thread_id
         FROM messages_fts f
         JOIN indexed_messages m ON m.id = f.rowid
         WHERE messages_fts MATCH $expr`,
        { expr },
      );
      for (const row of rows) {
        if (allowed.has(row.thread_id)) result.add(row.thread_id);
      }
    }
    if ([...term].length >= 3) {
      const triRows = this.#safeQuery<{ thread_id: string }>(
        `SELECT DISTINCT m.thread_id
         FROM messages_trigram f
         JOIN indexed_messages m ON m.id = f.rowid
         WHERE messages_trigram MATCH $expr`,
        { expr: trigramMatchExpr(term) },
      );
      for (const row of triRows) {
        if (allowed.has(row.thread_id)) result.add(row.thread_id);
      }
    } else if (expr === undefined) {
      const rows = this.#db
        .query<{ thread_id: string }, { term: string }>(
          "SELECT DISTINCT thread_id FROM indexed_messages WHERE instr(lower(text), $term) > 0",
        )
        .all({ term });
      for (const row of rows) {
        if (allowed.has(row.thread_id)) result.add(row.thread_id);
      }
    }
    return result;
  }

  #threadsMatchingMetaTerm(term: string, allowed: ReadonlyMap<string, number>): Set<string> {
    const result = new Set<string>();
    const expr = unicodePrefixExpr(term);
    if (expr !== undefined) {
      const rows = this.#safeQuery<{ thread_id: string }>(
        "SELECT DISTINCT thread_id FROM threads_fts WHERE threads_fts MATCH $expr",
        { expr },
      );
      for (const row of rows) {
        if (allowed.has(row.thread_id)) result.add(row.thread_id);
      }
    }
    const subRows = this.#db
      .query<{ thread_id: string }, { term: string }>(
        "SELECT thread_id FROM indexed_threads WHERE instr(lower(title), $term) > 0 OR instr(lower(workspace_name), $term) > 0",
      )
      .all({ term });
    for (const row of subRows) {
      if (allowed.has(row.thread_id)) result.add(row.thread_id);
    }
    return result;
  }

  #safeQuery<T>(sql: string, params: Record<string, string>): T[] {
    try {
      return this.#db.query<T, Record<string, string>>(sql).all(params);
    } catch {
      return [];
    }
  }
}
