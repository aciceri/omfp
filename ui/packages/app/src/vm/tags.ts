/**
 * Searching threads by tag (UI-2081, UI-2082): a search starting with `#` is about tags, and only such a search is.
 * Each `#word` names a tag or how it starts, a bare `#` any tag; the other words search among the tagged threads.
 */

import type { ThreadSummary } from "@omfp/protocol";

export interface TagQuery {
  /** Lowercase, without `#`; `""` is any tag. Never empty. */
  readonly tags: readonly string[];
  /** The words that name no tag. */
  readonly words: string;
}

/** The tags `text` asks for; `undefined` for an ordinary search. */
export function parseTagQuery(text: string): TagQuery | undefined {
  const words = text.trim().split(/\s+/);
  if (words[0]?.startsWith("#") !== true) return undefined;
  return {
    tags: words
      .filter((word) => word.startsWith("#"))
      .map((word) => word.replace(/^#+/, "").normalize("NFC").toLowerCase()),
    words: words.filter((word) => !word.startsWith("#")).join(" "),
  };
}

/** Whether the thread has every one of `tags`. */
export function hasTags(thread: Pick<ThreadSummary, "tags">, tags: readonly string[]): boolean {
  return tags.every((wanted) => thread.tags?.some((tag) => tag.startsWith(wanted)) === true);
}

/** `#fav #work` */
export function tagLabel(tags: readonly string[]): string {
  return tags.map((tag) => `#${tag}`).join(" ");
}
