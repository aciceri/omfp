/**
 * A thread's transcript read from its newest pi session file, without starting its host or loading pi: after a daemon
 * restart a thread shown in a window has its history before its host runs. The file (`<sessionDir>/*.jsonl`, the one
 * modified last) is pi's session format version 3: a `session` header (`id`), then entries linked by `id`/`parentId`;
 * the active branch is the path from the last entry to the root. The transcript projects its `message` entries and
 * voice logs (`custom_message`, DMN-1669), dropping pi's `system` messages like the thread host. Compactions and
 * other entries are not projected here: the host's own `history` replaces this one once it starts.
 *
 * The file is read as a stream, line by line; only the fields the path walk needs are kept per entry.
 */

import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import type { AgentMessage, ThreadEvent } from "@omfp/core";
import { VOICE_LOG_CUSTOM_TYPE } from "../voice-log.ts";

/** One entry of the session, reduced to what the walk needs. */
interface Entry {
  parentId: string | undefined;
  message: AgentMessage | undefined;
}

/** The `history` event of the newest session in `sessionDir`, or `undefined` when there is none. */
export async function sessionHistory(
  sessionDir: string,
): Promise<Extract<ThreadEvent, { kind: "history" }> | undefined> {
  const file = await newestSession(sessionDir);
  if (file === undefined) return undefined;
  let sessionId: string | undefined;
  let first = true;
  let leaf: string | undefined;
  const entries = new Map<string, Entry>();
  for await (const line of lines(file)) {
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof value !== "object" || value === null) continue;
    const record = value as Record<string, unknown>;
    if (first) {
      first = false;
      if (record.type !== "session" || typeof record.id !== "string") return undefined;
      sessionId = record.id;
      continue;
    }
    if (typeof record.id !== "string") continue;
    const message = record.type === "message" ? transcriptMessage(record.message) : voiceLogMessage(record);
    entries.set(record.id, { parentId: typeof record.parentId === "string" ? record.parentId : undefined, message });
    leaf = record.id;
  }
  if (sessionId === undefined) return undefined;
  const messages: AgentMessage[] = [];
  // At most one step per entry, so a cycle in a damaged file ends the walk.
  for (let id = leaf, steps = 0; id !== undefined && steps <= entries.size; steps++) {
    const entry = entries.get(id);
    if (entry === undefined) break;
    if (entry.message !== undefined) messages.push(entry.message);
    id = entry.parentId;
  }
  messages.reverse();
  return { kind: "history", session: { session_id: sessionId, session_file: file, resumed: true }, messages };
}

/** A message of the transcript: any record with a role, except pi's `system` messages. */
function transcriptMessage(value: unknown): AgentMessage | undefined {
  if (typeof value !== "object" || value === null || !("role" in value)) return undefined;
  if (typeof value.role !== "string" || value.role === "system") return undefined;
  // `@omfp/core`'s `AgentMessage` is pi's message, as an open record of each role.
  return value as AgentMessage;
}

/** Project the voice-log entry into the custom message pi would emit on opening the session. */
function voiceLogMessage(record: Record<string, unknown>): AgentMessage | undefined {
  if (
    record.type !== "custom_message" ||
    record.customType !== VOICE_LOG_CUSTOM_TYPE ||
    typeof record.content !== "string" ||
    typeof record.timestamp !== "string"
  ) {
    return undefined;
  }
  const timestamp = Date.parse(record.timestamp);
  if (!Number.isFinite(timestamp)) return undefined;
  return {
    role: "custom",
    customType: VOICE_LOG_CUSTOM_TYPE,
    content: record.content,
    display: true,
    details: record.details,
    timestamp,
  };
}

/** The session file of `sessionDir` modified last; `undefined` when the directory has none. */
async function newestSession(sessionDir: string): Promise<string | undefined> {
  const names = await readdir(sessionDir).catch(() => []);
  let newest: { file: string; modified: number } | undefined;
  for (const name of names) {
    if (!name.endsWith(".jsonl")) continue;
    const file = join(sessionDir, name);
    const info = await stat(file).catch(() => undefined);
    if (info === undefined || !info.isFile()) continue;
    const modified = info.mtimeMs;
    if (newest === undefined || modified > newest.modified || (modified === newest.modified && file > newest.file)) {
      newest = { file, modified };
    }
  }
  return newest?.file;
}

/** The non-empty lines of `file`, read as a stream. */
async function* lines(file: string): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let pending = "";
  for await (const chunk of Bun.file(file).stream()) {
    const parts = (pending + decoder.decode(chunk, { stream: true })).split("\n");
    pending = parts.pop() ?? "";
    for (const part of parts) if (part.trim() !== "") yield part;
  }
  pending += decoder.decode();
  if (pending.trim() !== "") yield pending;
}
