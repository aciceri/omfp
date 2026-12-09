/**
 * Bounded delegation results for one native voice session (DMN-1615). The trusted thread adapter supplies final
 * assistant text; this store does not read thread history or logs. It has no provider or wire dependencies.
 */

export interface NativeResultLimits {
  /** Maximum UTF-8 bytes returned in one text chunk (default 8 KiB). */
  chunkBytes?: number;
  /** Maximum UTF-8 bytes retained by the session across all results (default 256 KiB). */
  maxBytes?: number;
  /** Maximum tracked jobs, including pending and failed jobs (default 16). */
  maxJobs?: number;
}

export type NativeResult =
  | { state: "pending" }
  | { state: "ready"; text: string; nextIndex: number | null }
  | { state: "capacity_exceeded" }
  | { state: "invalid_text" }
  | { state: "invalid_index" }
  | { state: "not_found" };

type Failure = "capacity_exceeded" | "invalid_text";
type Entry = "pending" | Failure | { chunks: readonly string[]; bytes: number };

function limit(name: string, value: number, min: number): number {
  if (!Number.isSafeInteger(value) || value < min) throw new RangeError(`${name} must be an integer >= ${min}`);
  return value;
}

/** Partitions UTF-8 text at code point boundaries, without encoding or scanning beyond the available budget. */
function partition(text: string, chunkBytes: number, availableBytes: number): Exclude<Entry, "pending"> {
  const chunks: string[] = [];
  let start = 0;
  let end = 0;
  let bytes = 0;
  let chunkSize = 0;
  for (const point of text) {
    const code = point.charCodeAt(0);
    if (point.length === 1 && code >= 0xd800 && code <= 0xdfff) return "invalid_text";
    const width = point.length === 2 ? 4 : code < 0x80 ? 1 : code < 0x800 ? 2 : 3;
    if (width > availableBytes - bytes) return "capacity_exceeded";
    if (chunkSize + width > chunkBytes) {
      chunks.push(text.slice(start, end));
      start = end;
      chunkSize = 0;
    }
    end += point.length;
    bytes += width;
    chunkSize += width;
  }
  chunks.push(text.slice(start));
  return { chunks, bytes };
}

export class NativeResults {
  readonly #jobs = new Map<string, Entry>();
  readonly #chunkBytes: number;
  readonly #maxBytes: number;
  readonly #maxJobs: number;
  #bytes = 0;
  #closed = false;

  constructor(options: NativeResultLimits = {}) {
    // At least four bytes are needed to return any Unicode code point intact.
    this.#chunkBytes = limit("chunkBytes", options.chunkBytes ?? 8 * 1024, 4);
    this.#maxBytes = limit("maxBytes", options.maxBytes ?? 256 * 1024, 0);
    this.#maxJobs = limit("maxJobs", options.maxJobs ?? 16, 1);
  }

  /** Reserve a job before dispatching it. A full session rejects new jobs rather than evicting existing ones. */
  start(): string {
    if (this.#closed) throw new Error("native result store is closed");
    if (this.#jobs.size >= this.#maxJobs) throw new RangeError("native result job limit reached");
    const id = crypto.randomUUID();
    this.#jobs.set(id, "pending");
    return id;
  }

  /** Settle a pending job exactly once. Returns its first chunk, or an explicit failure without retaining text. */
  complete(id: string, finalAssistantText: string): NativeResult {
    const job = this.#jobs.get(id);
    if (job === undefined) throw new Error("native result job not found");
    if (job !== "pending") throw new Error("native result job already settled");
    const result = partition(finalAssistantText, this.#chunkBytes, this.#maxBytes - this.#bytes);
    this.#jobs.set(id, result);
    if (typeof result !== "string") this.#bytes += result.bytes;
    return this.check(id);
  }

  /** Poll a job or fetch a zero-based chunk. Reads are repeatable until the job is released or the session closes. */
  check(id: string, index = 0): NativeResult {
    const job = this.#jobs.get(id);
    if (job === undefined) return { state: "not_found" };
    if (!Number.isSafeInteger(index) || index < 0) return { state: "invalid_index" };
    if (typeof job === "string") return { state: job };
    const text = job.chunks[index];
    if (text === undefined) return { state: "invalid_index" };
    return { state: "ready", text, nextIndex: index + 1 < job.chunks.length ? index + 1 : null };
  }

  /** Forget one job, including any result bytes it was holding. */
  release(id: string): boolean {
    const job = this.#jobs.get(id);
    if (job === undefined) return false;
    if (typeof job !== "string") this.#bytes -= job.bytes;
    return this.#jobs.delete(id);
  }

  /** Close with the voice session so pending jobs cannot publish late results. */
  close(): void {
    this.#closed = true;
    this.#jobs.clear();
    this.#bytes = 0;
  }
}
