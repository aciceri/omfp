/**
 * The SQLite reader: the file shows the database's schema; `<db>:<table>` a table's or view's rows, `<db>:<query>`
 * the rows of one read-only query (SELECT, WITH or VALUES; anything else is refused, and the database is opened
 * read-only), each a page of `offset` (1-based row) and `limit` rows as a Markdown table. Every read runs in a worker of
 * its own (`sqlite-worker.ts`), terminated when the read is cancelled or takes longer than `timeoutMs`, so a long query
 * never blocks the workspace host. The extensions, the rows of a page, the longest cell and the time are options.
 */

import type { FileReadCall, ReaderAnswer } from "../../../daemon/src/workspace/api.ts";
import { deadline, reasonOf } from "./common.ts";
import type { SqliteReply, SqliteRequest } from "./sqlite-worker.ts";

/** What the SQLite reader takes. */
export interface SqliteOptions {
  /** The extensions; `[".sqlite", ".sqlite3", ".db", ".db3"]` by default. */
  extensions?: string[];
  /** The rows of a page without `limit`; 100 by default. */
  rows?: number;
  /** The longest cell shown, in characters; 500 by default. */
  maxCellChars?: number;
  /** How long one read may take, in ms; 10 s by default. */
  timeoutMs?: number;
}

const DEFAULTS: Required<SqliteOptions> = {
  extensions: [".sqlite", ".sqlite3", ".db", ".db3"],
  rows: 100,
  maxCellChars: 500,
  timeoutMs: 10_000,
};

/** What `read` tells the model about SQLite databases. */
export const SQLITE_DESCRIPTION =
  "a SQLite database, opened read-only: the file shows its schema; `<db>:<table>` a table's rows, " +
  "`<db>:SELECT …` the rows of one read-only query (SELECT, WITH or VALUES), paged by rows with `offset`/`limit`.";

/** The SQLite reader's extensions and its `read`. */
export function sqliteReader(options: SqliteOptions = {}) {
  const settings = { ...DEFAULTS, ...options };
  return {
    extensions: settings.extensions,
    async read(path: string, call: FileReadCall): Promise<ReaderAnswer> {
      const request: SqliteRequest = {
        path,
        ...(call.selector === undefined ? {} : { selector: call.selector }),
        offset: call.offset ?? 1,
        limit: call.limit ?? settings.rows,
        maxCellChars: settings.maxCellChars,
      };
      using read = deadline(call.signal, settings.timeoutMs, path);
      const text = await inWorker(request, read.signal);
      // The schema is paged by lines by the core; rows by the worker.
      const rows = call.selector !== undefined;
      return { text, contentType: rows ? "text/markdown" : "text/plain", paged: rows };
    },
  };
}

/** Runs `request` in a new worker, terminated once it answers or `signal` aborts. */
async function inWorker(request: SqliteRequest, signal: AbortSignal): Promise<string> {
  if (signal.aborted) throw reasonOf(signal);
  const worker = new Worker(new URL("./sqlite-worker.ts", import.meta.url));
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  const stop = () => reject(reasonOf(signal));
  signal.addEventListener("abort", stop, { once: true });
  worker.onmessage = (event: MessageEvent<SqliteReply>) => {
    const reply = event.data;
    if ("error" in reply) reject(new Error(reply.error));
    else resolve(reply.text);
  };
  worker.onerror = (event) => reject(new Error(event.message));
  worker.postMessage(request);
  try {
    return await promise;
  } finally {
    signal.removeEventListener("abort", stop);
    worker.terminate();
  }
}
