/**
 * Conversation search (DMN-076, `threads.search`): the user and assistant text of every thread's pi session files
 * (`<sessionDir>/*.jsonl`), read directly, without starting a host; most recently written thread first, at most
 * {@link MAX_RESULTS}, each with a snippet around its first match. The same reading finds the message a fork ends at
 * (DMN-304, {@link messageEntry}).
 */

import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import type { ThreadSearchResult, ThreadSearchResults } from "@omfp/protocol";
import type { KernelContext } from "../kernel/context.ts";
import { Params } from "../kernel/errors.ts";

/** At most this many results. */
const MAX_RESULTS = 200;
/** Shorter queries (in characters, after trimming) find nothing. */
const MIN_QUERY_CHARS = 2;
/** Characters of context kept before and after the match in a snippet. */
const CONTEXT_BEFORE = 30;
const CONTEXT_AFTER = 60;
/** Characters of a message's first line kept as a fork's lineage (DMN-304). */
const FORK_MESSAGE_CHARS = 120;

export function install(k: KernelContext): void {
  k.methods.define("threads.search", async (raw): Promise<ThreadSearchResults> => {
    const query = new Params("threads.search", raw).string("query");
    return { results: await search(k, query) };
  });
}

/** The threads whose conversation contains `query`, case-insensitive (DMN-076). */
async function search(k: KernelContext, query: string): Promise<ThreadSearchResult[]> {
  const needle = query.trim().toLowerCase();
  if ([...query.trim()].length < MIN_QUERY_CHARS) return [];
  const hits = await Promise.all(
    k.threads.list().map(async (thread) => {
      const files = await sessionFiles(thread.sessionDir);
      let modified = 0;
      let snippet: string | undefined;
      for (const file of files) {
        modified = Math.max(modified, file.modified);
        snippet ??= await firstMatch(file.path, needle);
      }
      return snippet === undefined ? undefined : { threadId: thread.id, snippet, modified };
    }),
  );
  return hits
    .filter((hit) => hit !== undefined)
    .sort((a, b) => b.modified - a.modified || (a.threadId < b.threadId ? -1 : 1))
    .slice(0, MAX_RESULTS)
    .map(({ threadId, snippet }) => ({ threadId, snippet }));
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

/** The snippet of the first user or assistant text in `file` containing `needle` (lowercase). */
async function firstMatch(file: string, needle: string): Promise<string | undefined> {
  for await (const entry of entries(file)) {
    for (const text of messageTexts(entry)) {
      const found = snippet(text, needle);
      if (found !== undefined) return found;
    }
  }
  return undefined;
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

/** The texts of a `message` entry with role `user` or `assistant`: its string content, or its `text` blocks. */
export function messageTexts(entry: Record<string, unknown>): string[] {
  if (entry.type !== "message" || typeof entry.message !== "object" || entry.message === null) return [];
  const message = entry.message as Record<string, unknown>;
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

/**
 * The context of the first case-insensitive occurrence of `needle` (lowercase) in `text`: whitespace collapsed, `…`
 * where cut; `undefined` when there is none.
 */
export function snippet(text: string, needle: string): string | undefined {
  const chars = [...text];
  // Each lowercase character with the index of the original character it comes from.
  const lowered: { index: number; char: string }[] = [];
  chars.forEach((char, index) => {
    for (const lower of char.toLowerCase()) lowered.push({ index, char: lower });
  });
  const wanted = [...needle];
  let start = -1;
  for (let at = 0; at + wanted.length <= lowered.length && start < 0; at++) {
    if (wanted.every((char, offset) => lowered[at + offset]?.char === char)) start = at;
  }
  if (start < 0) return undefined;
  const first = lowered[start]?.index ?? 0;
  const last = lowered[start + wanted.length - 1]?.index ?? first;
  const from = Math.max(0, first - CONTEXT_BEFORE);
  const to = Math.min(chars.length, last + 1 + CONTEXT_AFTER);
  const body = chars
    .slice(from, to)
    .join("")
    .split(/\s+/)
    .filter((word) => word !== "")
    .join(" ");
  return `${from > 0 ? "…" : ""}${body}${to < chars.length ? "…" : ""}`;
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
