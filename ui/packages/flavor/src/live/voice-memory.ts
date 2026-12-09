// Bounded private snapshots of finalized same-thread Claude voice memory (DMN-1640).
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import type { LiveLine } from "./types.ts";
import { MAX_WORK_RESULT_INPUT, MAX_WORK_RESULT_TEXT, type VoiceConversationEntry } from "./voice-router.ts";

export interface VoiceMemory {
  turns: number;
  lines: LiveLine[];
  conversation: VoiceConversationEntry[];
  excerpt?: true;
  recentSearch?: string;
}

export const MAX_VOICE_LINES = 64;
export const MAX_VOICE_ENTRIES = 128;
export const MAX_VOICE_LINE_TEXT = 4_096;
const MAX_LOOKUP_TEXT = 2_000;
const MAX_QUERY = 256;
const MAX_FILE = 256 * 1024;
const MAX_THREADS_ON_DISK = 128;
const MAX_THREADS_IN_MEMORY = 8;

export function clipVoiceText(text: string): string {
  return text.length <= MAX_VOICE_LINE_TEXT
    ? text
    : `${text.slice(0, MAX_VOICE_LINE_TEXT - 1).replace(/\p{Cs}$/u, "")}…`;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
const textWithin = (value: unknown, limit: number): value is string =>
  typeof value === "string" && value.length <= limit && value.trim().length > 0;
const turnNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

function lineOf(value: unknown): LiveLine | undefined {
  const line = record(value);
  if (!line) return;
  const { role, text, turn, final } = line;
  if (
    (role === "user" || role === "assistant") &&
    textWithin(text, MAX_VOICE_LINE_TEXT) &&
    turnNumber(turn) &&
    turn > 0 &&
    final === true
  ) {
    return { role, text, turn, final };
  }
  return undefined;
}

function entryOf(value: unknown): VoiceConversationEntry | undefined {
  const entry = record(value);
  if (!entry) return;
  const { role, text, query, result, foundSources, utterance, truncated } = entry;
  if ((role === "user" || role === "assistant") && textWithin(text, MAX_VOICE_LINE_TEXT)) return { role, text };
  if (
    role === "lookup" &&
    textWithin(query, MAX_QUERY) &&
    (result === null || textWithin(result, MAX_LOOKUP_TEXT)) &&
    (foundSources === undefined || foundSources === true)
  ) {
    return { role, query, result, ...(foundSources === true ? { foundSources } : {}) };
  }
  if (
    role === "work_result" &&
    typeof utterance === "string" &&
    utterance.length <= MAX_WORK_RESULT_INPUT &&
    textWithin(text, MAX_WORK_RESULT_TEXT) &&
    (truncated === undefined || truncated === true)
  ) {
    return { role, utterance, text, ...(truncated === true ? { truncated } : {}) };
  }
  return undefined;
}

function decode(value: unknown): VoiceMemory | undefined {
  const row = record(value);
  if (!row) return;
  const { version, turns, lines, conversation, recentSearch, excerpt } = row;
  if (
    version !== 1 ||
    !turnNumber(turns) ||
    !Array.isArray(lines) ||
    lines.length > MAX_VOICE_LINES ||
    !Array.isArray(conversation) ||
    conversation.length > MAX_VOICE_ENTRIES ||
    (excerpt !== undefined && excerpt !== true) ||
    (recentSearch !== undefined && !textWithin(recentSearch, MAX_QUERY))
  )
    return;
  const parsedLines: LiveLine[] = [];
  const parsedConversation: VoiceConversationEntry[] = [];
  let previous = 0;
  for (const raw of lines) {
    const line = lineOf(raw);
    if (!line || line.turn <= previous || line.turn > turns) return;
    parsedLines.push(line);
    previous = line.turn;
  }
  for (const raw of conversation) {
    const entry = entryOf(raw);
    if (!entry) return;
    parsedConversation.push(entry);
  }
  return {
    turns,
    lines: parsedLines,
    conversation: parsedConversation,
    ...(recentSearch === undefined ? {} : { recentSearch }),
    ...(excerpt === true ? { excerpt } : {}),
  };
}

function boundedSuffix<T>(entries: T[], maxBytes: number): T[] {
  let i = entries.length;
  while (i > 0) {
    maxBytes -= Buffer.byteLength(JSON.stringify(entries[i - 1])) + 1;
    if (maxBytes < 0) break;
    i--;
  }
  return entries.slice(i);
}

function snapshot(value: VoiceMemory): VoiceMemory {
  const lines = value.lines.slice(-MAX_VOICE_LINES).flatMap((raw) => {
    const line = lineOf(raw);
    return line ? [line] : [];
  });
  const conversation = value.conversation.slice(-MAX_VOICE_ENTRIES).flatMap((raw) => {
    const entry = entryOf(raw);
    return entry ? [entry] : [];
  });
  // Reserve space for the envelope and give each sequence half its own budget.
  const budget = MAX_FILE / 2 - 1_024;
  const retained = boundedSuffix(conversation, budget);
  return {
    turns: value.turns,
    lines: boundedSuffix(lines, budget),
    conversation: retained,
    ...(retained.length !== value.conversation.length || value.excerpt ? { excerpt: true } : {}),
    ...(textWithin(value.recentSearch, MAX_QUERY) ? { recentSearch: value.recentSearch } : {}),
  };
}

export function createVoiceMemoryStore(dataDir: string) {
  const dir = join(dataDir, "claude-voice-memory");
  const history = new Map<string, VoiceMemory>();
  let writes = Promise.resolve();
  const owned = (st: { uid: number; mode: number }) =>
    (process.getuid === undefined || process.getuid() === st.uid) && (st.mode & 0o077) === 0;
  const fileFor = (id: string) => join(dir, `${createHash("sha256").update(id).digest("hex")}.json`);
  const cache = (id: string, value: VoiceMemory) => {
    history.delete(id);
    history.set(id, value);
    for (const key of history.keys()) {
      if (history.size <= MAX_THREADS_IN_MEMORY) break;
      history.delete(key);
    }
  };
  async function privateDir(create = false): Promise<boolean> {
    try {
      if (create)
        await mkdir(dir, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "EEXIST") throw error;
        });
      const st = await lstat(dir);
      return st.isDirectory() && owned(st);
    } catch {
      return false;
    }
  }
  function enqueue(work: () => Promise<void>): Promise<void> {
    // Mic close/reopen, deletion and concurrent finalizations cannot reorder writes.
    writes = writes.then(work).catch(() => undefined);
    return writes;
  }
  async function prune(savedFile: string) {
    const names = await readdir(dir);
    for (const name of names) {
      if (!/^[\da-f-]{36}\.tmp$/.test(name)) continue;
      const path = join(dir, name);
      const modified = await lstat(path).then(
        (st) => st.mtimeMs,
        () => undefined,
      );
      // A killed worker can leave a private atomic-write temporary file behind. Do not touch active writers.
      if (modified !== undefined && Date.now() - modified > 60_000) await rm(path, { force: true });
    }
    const files = names.filter((name) => /^[\da-f]{64}\.json$/.test(name));
    if (files.length <= MAX_THREADS_ON_DISK) return;
    const entries = await Promise.all(
      files.map(async (name) => {
        const path = join(dir, name);
        const mtime = await lstat(path).then(
          (st) => st.mtimeMs,
          () => 0,
        );
        return { path, mtime };
      }),
    );
    entries.sort((a, b) => b.mtime - a.mtime);
    for (const { path } of entries.filter((entry) => entry.path !== savedFile).slice(MAX_THREADS_ON_DISK - 1)) {
      await rm(path, { force: true });
    }
  }
  return {
    flush: () => writes,
    async read(id: string): Promise<VoiceMemory | undefined> {
      const cached = history.get(id);
      if (cached) {
        cache(id, cached);
        return structuredClone(cached);
      }
      await writes;
      if (!(await privateDir())) return;
      try {
        const handle = await open(fileFor(id), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const st = await handle.stat();
          if (!st.isFile() || !owned(st) || st.size > MAX_FILE) return;
          const contents = Buffer.alloc(st.size + 1);
          const { bytesRead } = await handle.read(contents, 0, contents.length, 0);
          if (bytesRead !== st.size) return;
          return decode(JSON.parse(contents.toString("utf8", 0, bytesRead)));
        } finally {
          await handle.close();
        }
      } catch {
        // Missing, insecure or damaged files must not prevent a new call or expose their contents.
        return undefined;
      }
    },
    remember(id: string, value: VoiceMemory): Promise<void> {
      const saved = snapshot(value);
      cache(id, saved);
      return enqueue(async () => {
        if (!(await privateDir(true))) return;
        const pending = join(dir, `${crypto.randomUUID()}.tmp`);
        try {
          const handle = await open(pending, "wx", 0o600);
          try {
            await handle.writeFile(JSON.stringify({ version: 1, ...saved }));
          } finally {
            await handle.close();
          }
          const file = fileFor(id);
          await rename(pending, file);
          await prune(file);
        } finally {
          await rm(pending, { force: true });
        }
      });
    },
    forget(id: string): Promise<void> {
      history.delete(id);
      return enqueue(async () => {
        if (await privateDir()) await rm(fileFor(id), { force: true });
      });
    },
  };
}
