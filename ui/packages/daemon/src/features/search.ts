/**
 * Conversation search (DMN-076, DMN-1188, DMN-2112, `threads.search`): persistent SQLite FTS5 full-text index of user
 * and assistant text across both Pi session files (`<sessionDir>/*.jsonl`) and native journals
 * (`<sessionDir>/native.sqlite`), maintained and queried off the kernel in a search worker (`search-worker.ts`)
 * without starting a host; most recently updated thread first, at most {@link MAX_RESULTS}, each with a snippet around
 * its match. Unchanged sessions are skipped by file fingerprint, deleted threads are pruned, and live message events
 * trigger a debounced background index refresh. The same JSONL reading finds the message a fork ends at (DMN-304,
 * {@link messageEntry}).
 */

import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { activity } from "@omfp/core";
import type { ThreadSearchResult, ThreadSearchResults } from "@omfp/protocol";
import type { CallContext, KernelContext } from "../kernel/context.ts";
import { Params } from "../kernel/errors.ts";
import { RpcFailure } from "../rpc.ts";
import { INDEX_FILENAME, matchThreadTexts, parseSearchTerms, readThreadTexts } from "./search-index.ts";

/** At most this many results. */
const MAX_RESULTS = 200;
/** Shorter queries (in characters, after trimming) find nothing. */
const MIN_QUERY_CHARS = 2;
/** Longer queries (in characters, after trimming) are `bad_request`. */
const MAX_QUERY_CHARS = 1_000;
/** A search still reading after this long (ms) answers what it found so far. */
const SEARCH_DEADLINE_MS = 10_000;
/** At most this many searches run at once: one more cancels the oldest. */
const MAX_SEARCHES = 4;
/** Threads a search worker reads at once. */
export const SCAN_CONCURRENCY = 4;
/** Delay after live message activity before refreshing the search index in the background (ms). */
const BACKGROUND_SYNC_DELAY_MS = 1_500;
/** Characters of context kept before and after the match in a snippet. */
const CONTEXT_BEFORE = 30;
const CONTEXT_AFTER = 60;
/** Characters of a message's first line kept as a fork's lineage (DMN-304). */
const FORK_MESSAGE_CHARS = 120;

const WORKER = new URL("./search-worker.ts", import.meta.url);

/** A thread a search worker indexes or reads. */
export interface SearchThread {
  threadId: string;
  sessionDir: string;
  title: string;
  workspaceName: string;
  updatedAt: number;
}

/** What the kernel sends a search worker: `needle` is the trimmed, lowercased query (empty for background sync). */
export interface SearchRequest {
  dbPath: string;
  needle: string;
  threads: SearchThread[];
  syncOnly?: boolean;
}

/** A matching thread: the snippet of its match, and when its session or thread was last updated (ms). */
export interface SearchHit {
  threadId: string;
  snippet: string;
  modified: number;
}

/** What a search worker posts: each matching thread as it finds it, then `done`. */
export type SearchReply = { kind: "hit"; hit: SearchHit } | { kind: "done" };

export function install(k: KernelContext): void {
  const dbPath = join(k.paths.dataDir, INDEX_FILENAME);
  // The running searches by caller, oldest first: each entry cancels its search.
  const running = new Map<string, () => void>();
  let stopped = false;
  let bgTimer: ReturnType<typeof setTimeout> | undefined;
  let bgWorker: Worker | undefined;

  const snapshotThreads = (): SearchThread[] =>
    k.threads.list().map((thread) => ({
      threadId: thread.id,
      sessionDir: thread.sessionDir,
      title: thread.row.title,
      workspaceName: thread.workspace.name,
      updatedAt: thread.row.updatedAt,
    }));

  const cancelBackground = () => {
    if (bgTimer !== undefined) {
      clearTimeout(bgTimer);
      bgTimer = undefined;
    }
    if (bgWorker !== undefined) {
      bgWorker.terminate();
      bgWorker = undefined;
    }
  };

  const scheduleBackgroundSync = () => {
    if (stopped || running.size > 0) return;
    if (bgTimer !== undefined) clearTimeout(bgTimer);
    bgTimer = setTimeout(() => {
      bgTimer = undefined;
      if (stopped || running.size > 0 || bgWorker !== undefined) return;
      const worker = new Worker(WORKER);
      bgWorker = worker;
      const done = () => {
        if (bgWorker === worker) bgWorker = undefined;
        worker.terminate();
      };
      worker.addEventListener("message", (event: MessageEvent<SearchReply>) => {
        if (event.data.kind === "done") done();
      });
      worker.addEventListener("error", (event) => {
        event.preventDefault();
        done();
      });
      worker.addEventListener("close", done);
      worker.postMessage({ dbPath, needle: "", threads: snapshotThreads(), syncOnly: true } satisfies SearchRequest);
    }, BACKGROUND_SYNC_DELAY_MS);
  };

  const unsubEvents = k.threads.onEvent((_thread, event) => {
    const step = activity(event);
    if (event.kind === "history" || step?.type === "message_end") {
      scheduleBackgroundSync();
    }
  });
  const unsubStopped = k.threads.onStopped((_thread, how) => {
    if (how === "remove") scheduleBackgroundSync();
  });

  k.onStop(() => {
    stopped = true;
    unsubEvents();
    unsubStopped();
    cancelBackground();
    for (const cancel of [...running.values()]) cancel();
  });

  k.methods.define("threads.search", async (raw, call): Promise<ThreadSearchResults> => {
    const params = new Params("threads.search", raw);
    const query = params.string("query").trim();
    // A code point is one or two UTF-16 units: counting them only once the length is plausible.
    const chars = query.length > 2 * MAX_QUERY_CHARS ? query.length : [...query].length;
    if (chars < MIN_QUERY_CHARS) return { results: [] };
    if (chars > MAX_QUERY_CHARS) throw params.invalid(`\`query\` is longer than ${MAX_QUERY_CHARS} characters`);
    cancelBackground();
    const threads = snapshotThreads();
    const hits = await search(running, caller(call), { dbPath, needle: query.toLowerCase(), threads });
    return {
      results: hits
        .sort((a, b) => b.modified - a.modified || (a.threadId < b.threadId ? -1 : 1))
        .slice(0, MAX_RESULTS)
        .map(({ threadId, snippet }): ThreadSearchResult => ({ threadId, snippet })),
    };
  });
}

/** Who searches: a newer search of the same caller replaces its older one (DMN-1188). */
function caller(call: CallContext): string {
  const { principal } = call;
  if (principal.kind === "agent") return `agent:${principal.threadId}`;
  if (principal.kind === "workspace") return `workspace:${principal.workspaceId}`;
  return `${principal.kind}:${call.connection ?? call.client}`;
}

/**
 * Runs `request` in a search worker of its own: its hits once it is done, or those found by
 * {@link SEARCH_DEADLINE_MS}; `conflict` when a newer search of `key`, or one over {@link MAX_SEARCHES}, cancels it.
 */
function search(running: Map<string, () => void>, key: string, request: SearchRequest): Promise<SearchHit[]> {
  running.get(key)?.();
  for (const cancel of running.values()) {
    if (running.size < MAX_SEARCHES) break;
    cancel();
  }
  const { promise, resolve, reject } = Promise.withResolvers<SearchHit[]>();
  const hits: SearchHit[] = [];
  const worker = new Worker(WORKER);
  let settled = false;
  const finish = (settle: () => void) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    worker.terminate();
    if (running.get(key) === cancel) running.delete(key);
    settle();
  };
  const cancel = () => finish(() => reject(new RpcFailure("conflict", "a newer search replaced this one")));
  const timer = setTimeout(() => finish(() => resolve(hits)), SEARCH_DEADLINE_MS);
  worker.addEventListener("message", (event: MessageEvent<SearchReply>) => {
    if (event.data.kind === "hit") hits.push(event.data.hit);
    else finish(() => resolve(hits));
  });
  worker.addEventListener("error", (event) => {
    event.preventDefault();
    finish(() => reject(new RpcFailure("internal", `search failed: ${event.message}`)));
  });
  worker.addEventListener("close", () => finish(() => reject(new RpcFailure("internal", "search worker exited"))));
  running.set(key, cancel);
  worker.postMessage(request);
  return promise;
}

/** `thread`'s hit for `needle` (lowercase): reads Pi and native session files directly without opening the index. */
export async function searchThread(thread: SearchThread, needle: string): Promise<SearchHit | undefined> {
  const files = await sessionFiles(thread.sessionDir);
  let modified = thread.updatedAt;
  for (const file of files) modified = Math.max(modified, file.modified);
  const nativePath = join(thread.sessionDir, "native.sqlite");
  const nativeStat = await stat(nativePath).catch(() => undefined);
  const nativeDb = nativeStat?.isFile() === true ? nativePath : undefined;
  if (nativeStat?.isFile() === true) modified = Math.max(modified, nativeStat.mtimeMs);
  const texts = await readThreadTexts(
    files.map((f) => f.path),
    nativeDb,
  );
  const found = matchThreadTexts(texts, thread.title, thread.workspaceName, needle, parseSearchTerms(needle));
  return found === undefined ? undefined : { threadId: thread.threadId, snippet: found, modified };
}

/** A session file and when it was last written (ms). */
export interface SessionFile {
  path: string;
  modified: number;
}

/** The session files of a session directory, oldest name first (names start with a timestamp). */
export async function sessionFiles(dir: string): Promise<SessionFile[]> {
  const names = (await readdir(dir).catch(() => [])).filter((name) => name.endsWith(".jsonl")).sort();
  const files = await Promise.all(
    names.map(async (name) => {
      const path = join(dir, name);
      const info = await stat(path).catch(() => undefined);
      return info?.isFile() === true ? { path, modified: info.mtimeMs } : undefined;
    }),
  );
  return files.filter((file) => file !== undefined);
}

/** The session file of `dir` written last, as pi resumes it; `undefined` without one. */
export async function newestSessionFile(dir: string): Promise<string | undefined> {
  let newest: SessionFile | undefined;
  for (const file of await sessionFiles(dir)) {
    if (newest === undefined || file.modified >= newest.modified) newest = file;
  }
  return newest?.path;
}

/**
 * The first non-empty line of the user or assistant text of `message` entry `entryId` in `file` (DMN-304): at most
 * {@link FORK_MESSAGE_CHARS} characters, `…` where cut, `""` for a message without text; `undefined` when the file
 * has no such message entry.
 */
export async function messageEntry(file: string, entryId: string): Promise<string | undefined> {
  for await (const entry of entries(file)) {
    if (entry.type !== "message" || entry.id !== entryId) continue;
    const first =
      messageTexts(entry)
        .flatMap((text) => text.split("\n"))
        .map((line) => line.trim())
        .find((line) => line !== "") ?? "";
    const chars = [...first];
    return chars.length > FORK_MESSAGE_CHARS
      ? `${chars
          .slice(0, FORK_MESSAGE_CHARS - 1)
          .join("")
          .trimEnd()}…`
      : first;
  }
  return undefined;
}

/** The texts of a `message` object (Pi JSONL inner `message` or native journal row) with role `user` or `assistant`. */
export function extractMessageTexts(message: Record<string, unknown>): string[] {
  if (message.role !== "user" && message.role !== "assistant") return [];
  if (typeof message.content === "string") return [message.content];
  if (!Array.isArray(message.content)) return [];
  return message.content.flatMap((block: unknown) =>
    typeof block === "object" && block !== null && "type" in block && block.type === "text" && "text" in block
      ? typeof block.text === "string"
        ? [block.text]
        : []
      : [],
  );
}

/** The texts of a Pi session `message` entry with role `user` or `assistant`: its string content, or its `text` blocks. */
export function messageTexts(entry: Record<string, unknown>): string[] {
  if (entry.type !== "message" || typeof entry.message !== "object" || entry.message === null) return [];
  return extractMessageTexts(entry.message as Record<string, unknown>);
}

/**
 * The context of the first case-insensitive occurrence of `needle` (lowercase) in `text`: whitespace collapsed, `…`
 * where cut; `undefined` when there is none. Linear in `text` (DMN-1188).
 */
export function snippet(text: string, needle: string): string | undefined {
  let lowered = text.toLowerCase();
  // Where each unit of `lowered` comes from in `text`, when lowercasing changed lengths (`İ` is two units lowercased).
  let origin: number[] | undefined;
  if (lowered.length !== text.length) [lowered, origin] = lowercaseMapped(text);
  const at = lowered.indexOf(needle);
  if (at < 0) return undefined;
  const first = origin?.[at] ?? at;
  const lastStart = origin?.[at + needle.length - 1] ?? at + needle.length - 1;
  const last = needle === "" ? first : lastStart + unitsAt(text, lastStart);
  return formatSnippet(text, first, last);
}

/**
 * Diacritic-tolerant snippet matcher (used when exact case-insensitive substring did not match, e.g. `resume` vs
 * `Résumé`): folds NFKD marks per character while preserving exact indices back into `text`.
 */
export function snippetFolded(text: string, needle: string): string | undefined {
  const target = needle
    .normalize("NFKD")
    .toLowerCase()
    .replace(/\p{Mark}+/gu, "");
  if (target === "") return undefined;
  let folded = "";
  const origin: number[] = [];
  for (let at = 0; at < text.length; ) {
    const units = unitsAt(text, at);
    const piece = text
      .slice(at, at + units)
      .normalize("NFKD")
      .toLowerCase()
      .replace(/\p{Mark}+/gu, "");
    folded += piece;
    for (let i = 0; i < piece.length; i++) origin.push(at);
    at += units;
  }
  const at = folded.indexOf(target);
  if (at < 0) return undefined;
  const first = origin[at] ?? 0;
  const lastStart = origin[at + target.length - 1] ?? first;
  const last = lastStart + unitsAt(text, lastStart);
  return formatSnippet(text, first, last);
}

function formatSnippet(text: string, first: number, last: number): string {
  const from = back(text, first, CONTEXT_BEFORE);
  const to = forward(text, last, CONTEXT_AFTER);
  const body = text
    .slice(from, to)
    .split(/\s+/)
    .filter((word) => word !== "")
    .join(" ");
  return `${from > 0 ? "…" : ""}${body}${to < text.length ? "…" : ""}`;
}

/** `text` lowercased one character at a time, with the index in `text` each unit comes from. */
function lowercaseMapped(text: string): [string, number[]] {
  let lowered = "";
  const origin: number[] = [];
  for (let at = 0; at < text.length; ) {
    const units = unitsAt(text, at);
    const lower = text.slice(at, at + units).toLowerCase();
    lowered += lower;
    for (let unit = 0; unit < lower.length; unit++) origin.push(at);
    at += units;
  }
  return [lowered, origin];
}

/** The UTF-16 units of the character at `at`: 2 for a surrogate pair. */
function unitsAt(text: string, at: number): number {
  return (text.codePointAt(at) ?? 0) > 0xffff ? 2 : 1;
}

/** The index `chars` characters before `at` (at most to 0). */
function back(text: string, at: number, chars: number): number {
  let index = at;
  for (let left = chars; left > 0 && index > 0; left--) {
    const low = text.charCodeAt(index - 1);
    const high = index > 1 ? text.charCodeAt(index - 2) : 0;
    index -= low >= 0xdc00 && low <= 0xdfff && high >= 0xd800 && high <= 0xdbff ? 2 : 1;
  }
  return index;
}

/** The index `chars` characters after `at` (at most to the end). */
function forward(text: string, at: number, chars: number): number {
  let index = at;
  for (let left = chars; left > 0 && index < text.length; left--) index += unitsAt(text, index);
  return index;
}

/** The entries of a session file that parse as JSON objects, read as a stream; nothing when it cannot be read. */
export async function* entries(file: string): AsyncGenerator<Record<string, unknown>> {
  const decoder = new TextDecoder();
  let pending = "";
  const parse = (line: string) => {
    try {
      const value: unknown = JSON.parse(line);
      return typeof value === "object" && value !== null && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : undefined;
    } catch {
      return undefined;
    }
  };
  let stream: ReadableStream<Uint8Array>;
  try {
    stream = Bun.file(file).stream();
  } catch {
    return;
  }
  try {
    for await (const chunk of stream) {
      const lines = (pending + decoder.decode(chunk, { stream: true })).split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) {
        const entry = parse(line);
        if (entry !== undefined) yield entry;
      }
    }
  } catch {
    return;
  }
  const entry = parse(pending + decoder.decode());
  if (entry !== undefined) yield entry;
}
