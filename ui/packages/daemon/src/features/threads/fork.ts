/**
 * A forked thread's session (DMN-1072, DMN-303, DMN-304): a new pi session file in the new thread's session directory, copied
 * from the source thread's newest session file, which is only read. The copy has its own session id, the source file
 * as its `parentSession` and the new thread's workspace as its cwd (pi's `SessionManager.forkFrom`); a fork at an entry
 * keeps only the branch from the root to that entry (pi's `createBranchedSession`), through the tool results answering
 * it when it is an assistant message with tool calls, including any interleaved usage entries on that same branch.
 */

import { mkdir, open, rename } from "node:fs/promises";
import { join } from "node:path";
import { entries } from "../search.ts";

/** A session entry as the fork reads it. */
interface Entry {
  type?: unknown;
  id?: unknown;
  parentId?: unknown;
  message?: unknown;
  [key: string]: unknown;
}

/** What the branch walk keeps of an entry. */
interface Link {
  parentId: string | undefined;
  /** The first ancestor that is not a usage entry. */
  effectiveParentId: string | undefined;
  usage: boolean;
  /** The tool calls it makes (an assistant message). */
  calls: string[];
  /** The tool call it answers (a tool result). */
  answers: string | undefined;
}

/** Entries a write gathers before writing them out. */
const WRITE_BATCH = 256;

/**
 * Writes the fork of session file `source` into `dir` (created when missing) for a session in `cwd`, cut after
 * `entryId` when given; answers the new file. Throws when the source has no session header or no entry `entryId`.
 * The source is read as a stream, twice when cut (the branch's ids first, then its entries), and the copy written
 * as it is read, so a long session never sits whole in the kernel's memory.
 */
export async function writeFork(source: string, dir: string, cwd: string, entryId?: string): Promise<string> {
  let header: Entry | undefined;
  const links = new Map<string, Link>();
  /** Ids in file order, for the first answer of a tool call. */
  const order: string[] = [];
  for await (const entry of entries(source)) {
    if (entry.type === "session") {
      header ??= entry;
      if (entryId === undefined) break;
    } else if (entryId !== undefined && typeof entry.id === "string") {
      // Pi appends parents before children, so collapse any usage chain while indexing it.
      const parentId = typeof entry.parentId === "string" ? entry.parentId : undefined;
      const parent = parentId === undefined ? undefined : links.get(parentId);
      links.set(entry.id, {
        parentId,
        effectiveParentId: parent?.usage ? parent.effectiveParentId : parentId,
        usage: entry.type === "usage",
        calls: toolCallIds(entry),
        answers: toolResultId(entry),
      });
      order.push(entry.id);
    }
  }
  if (header === undefined) throw new Error(`${source} has no session header`);
  const kept = entryId === undefined ? undefined : branch(links, order, entryId);
  const id = Bun.randomUUIDv7();
  const timestamp = new Date().toISOString();
  const file = join(dir, `${timestamp.replace(/[:.]/g, "-")}_${id}.jsonl`);
  const forked = { type: "session", version: header.version ?? 3, id, timestamp, cwd, parentSession: source };
  await mkdir(dir, { recursive: true });
  // Written under another name, then renamed: nothing reads a half-written session (the thread's hydration).
  const partial = `${file}.part`;
  const out = await open(partial, "wx");
  try {
    let batch = [JSON.stringify(forked)];
    for await (const entry of entries(source)) {
      if (entry.type === "session" || typeof entry.id !== "string") continue;
      if (kept !== undefined && !kept.has(entry.id)) continue;
      batch.push(JSON.stringify(entry));
      if (batch.length >= WRITE_BATCH) {
        await out.write(`${batch.join("\n")}\n`);
        batch = [];
      }
    }
    if (batch.length > 0) await out.write(`${batch.join("\n")}\n`);
  } finally {
    await out.close();
  }
  await rename(partial, file);
  return file;
}

/** The ids from the root to `entryId`, extended through the tool results answering it. */
function branch(links: ReadonlyMap<string, Link>, order: readonly string[], entryId: string): Set<string> {
  const target = links.get(entryId);
  if (target === undefined) throw new Error(`no entry ${entryId}`);
  let leaf = entryId;
  const pending = new Set(target.calls);
  while (pending.size > 0) {
    const answer = order.find((id) => {
      const link = links.get(id);
      return link?.effectiveParentId === leaf && pending.has(link.answers ?? "");
    });
    if (answer === undefined) break;
    pending.delete(links.get(answer)?.answers ?? "");
    leaf = answer;
  }
  const path = new Set<string>();
  for (let id: string | undefined = leaf; id !== undefined && !path.has(id); id = links.get(id)?.parentId) {
    if (!links.has(id)) break;
    path.add(id);
  }
  return path;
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
