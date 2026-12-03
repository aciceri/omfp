/**
 * A forked thread's session (DMN-300..DMN-304): a new pi session file in the new thread's session directory, copied
 * from the source thread's newest session file, which is only read. The copy has its own session id, the source file
 * as its `parentSession` and the new thread's workspace as its cwd (pi's `SessionManager.forkFrom`); a fork at an entry
 * keeps only the branch from the root to that entry (pi's `createBranchedSession`), through the tool results answering
 * it when it is an assistant message with tool calls, so the new thread neither shows nor finds what came after.
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** A session entry as the fork reads it. */
interface Entry {
  type?: unknown;
  id?: unknown;
  parentId?: unknown;
  message?: unknown;
  [key: string]: unknown;
}

/**
 * Writes the fork of session file `source` into `dir` (created when missing) for a session in `cwd`, cut after
 * `entryId` when given; answers the new file. Throws when the source has no session header or no entry `entryId`.
 */
export function writeFork(source: string, dir: string, cwd: string, entryId?: string): string {
  const lines = readFileSync(source, "utf8").split("\n");
  const entries: Entry[] = [];
  let header: Entry | undefined;
  for (const line of lines) {
    if (line.trim() === "") continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof value !== "object" || value === null || Array.isArray(value)) continue;
    const entry = value as Entry;
    if (entry.type === "session") header ??= entry;
    else if (typeof entry.id === "string") entries.push(entry);
  }
  if (header === undefined) throw new Error(`${source} has no session header`);
  const kept = entryId === undefined ? entries : branch(entries, entryId);
  const id = Bun.randomUUIDv7();
  const timestamp = new Date().toISOString();
  const file = join(dir, `${timestamp.replace(/[:.]/g, "-")}_${id}.jsonl`);
  const forked = { type: "session", version: header.version ?? 3, id, timestamp, cwd, parentSession: source };
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, `${[forked, ...kept].map((entry) => JSON.stringify(entry)).join("\n")}\n`, { flag: "wx" });
  return file;
}

/** The entries from the root to `entryId`, extended through the tool results answering it, in file order. */
function branch(entries: readonly Entry[], entryId: string): Entry[] {
  const byId = new Map(entries.map((entry) => [entry.id as string, entry]));
  const target = byId.get(entryId);
  if (target === undefined) throw new Error(`no entry ${entryId}`);
  let leaf = target;
  const pending = new Set(toolCallIds(target));
  while (pending.size > 0) {
    const answer = entries.find((entry) => entry.parentId === leaf.id && pending.has(toolResultId(entry) ?? ""));
    if (answer === undefined) break;
    pending.delete(toolResultId(answer) ?? "");
    leaf = answer;
  }
  const path: Entry[] = [];
  const seen = new Set<string>();
  for (let entry: Entry | undefined = leaf; entry !== undefined; ) {
    const id = entry.id as string;
    if (seen.has(id)) break;
    seen.add(id);
    path.push(entry);
    entry = typeof entry.parentId === "string" ? byId.get(entry.parentId) : undefined;
  }
  return path.reverse();
}

/** The ids of the tool calls of an assistant `message` entry. */
function toolCallIds(entry: Entry): string[] {
  const message = entry.message;
  if (entry.type !== "message" || typeof message !== "object" || message === null) return [];
  if (!("role" in message) || message.role !== "assistant" || !("content" in message)) return [];
  if (!Array.isArray(message.content)) return [];
  return message.content.flatMap((block: unknown) =>
    typeof block === "object" && block !== null && "type" in block && block.type === "toolCall" && "id" in block
      ? typeof block.id === "string"
        ? [block.id]
        : []
      : [],
  );
}

/** The tool call a `toolResult` message entry answers. */
function toolResultId(entry: Entry): string | undefined {
  const message = entry.message;
  if (entry.type !== "message" || typeof message !== "object" || message === null) return undefined;
  if (!("role" in message) || message.role !== "toolResult" || !("toolCallId" in message)) return undefined;
  return typeof message.toolCallId === "string" ? message.toolCallId : undefined;
}
