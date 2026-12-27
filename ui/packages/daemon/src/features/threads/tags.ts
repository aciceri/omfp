/**
 * The user's tags on threads (DMN-2091, `threads.tag`): short words such as `favourite`, kept in the table
 * `thread_tags` and shown on the thread's summary (`tags`, PRT-745). A call adds and removes single tags, so two
 * windows tagging one thread never undo each other. Tagging is no use of the thread: its last use and place stay.
 */

import { decode } from "@omfp/core";
import type { ThreadSummary } from "@omfp/protocol";
import type { KernelContext } from "../../kernel/context.ts";
import { Params } from "../../kernel/errors.ts";
import { RpcFailure } from "../../rpc.ts";

const MIGRATIONS = [
  `CREATE TABLE IF NOT EXISTS thread_tags (
    thread_id TEXT NOT NULL,
    tag TEXT NOT NULL,
    PRIMARY KEY (thread_id, tag)
  ) WITHOUT ROWID`,
];
/** At most this many tags on one thread. */
const MAX_TAGS = 32;
/** One tag, without its `#`: what a search can name as one word. */
const TAG = /^[^\s#",\p{C}]{1,48}$/u;
const TagList = decode.arrayOf(decode.str);

/** The tags of a thread, in alphabetical order. */
function tagsOf(k: KernelContext, threadId: string): string[] {
  return k.store.db
    .query<{ tag: string }, [string]>("SELECT tag FROM thread_tags WHERE thread_id = ? ORDER BY tag")
    .all(threadId)
    .map(({ tag }) => tag);
}

/** The tags listed under `key`, lowercase and without a leading `#`; empty when absent. */
function tagList(params: Params, key: "add" | "remove"): string[] {
  const raw = params.raw(key);
  if (raw === undefined || raw === null) return [];
  const list = decode.decodeOrUndefined(TagList, raw);
  if (list === undefined) throw params.invalid(`\`${key}\` must be a list of tags`);
  return list.map((given) => {
    const tag = given.trim().replace(/^#/, "").normalize("NFC").toLowerCase();
    if (!TAG.test(tag))
      throw params.invalid(
        `\`${given}\` is not a tag. Use one word of at most 48 characters, without \`#\`, \`,\` or quotes`,
      );
    return tag;
  });
}

export function installTags(k: KernelContext): void {
  k.store.migrate("thread_tags", MIGRATIONS);
  k.threads.extend((thread) => {
    const tags = tagsOf(k, thread.id);
    return tags.length === 0 ? {} : { tags };
  });
  for (const thread of k.threads.list()) if (tagsOf(k, thread.id).length > 0) k.threads.publish(thread.id);

  k.methods.define("threads.tag", (raw): ThreadSummary => {
    const params = new Params("threads.tag", raw);
    const thread = k.threads.require(params.string("threadId"));
    const add = tagList(params, "add");
    const remove = tagList(params, "remove");
    const before = tagsOf(k, thread.id);
    const after = new Set([...before, ...add]);
    for (const tag of remove) after.delete(tag);
    if (after.size > MAX_TAGS && after.size > before.length)
      throw new RpcFailure("limit_reached", `A thread has at most ${MAX_TAGS} tags. Nothing changed.`);
    if (after.size === before.length && before.every((tag) => after.has(tag))) return thread.summary();
    k.store.db.transaction(() => {
      forgetTags(k, thread.id);
      const insert = k.store.db.query("INSERT INTO thread_tags (thread_id, tag) VALUES (?, ?)");
      for (const tag of after) insert.run(thread.id, tag);
    })();
    k.threads.publish(thread.id);
    return thread.summary();
  });
}

/** Drops the tags of a thread, as when it is deleted. */
export function forgetTags(k: KernelContext, threadId: string): void {
  k.store.db.query("DELETE FROM thread_tags WHERE thread_id = ?").run(threadId);
}
