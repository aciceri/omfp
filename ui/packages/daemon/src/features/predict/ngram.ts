/**
 * A word model of what the user writes (the role of omp 19.4.0's `ngram` word-completion engine): how often each word
 * appears, which word follows which, and the completions the user accepted or typed past. It completes the word at
 * the caret with the likeliest known word starting with it, preferring the words that followed the previous one.
 */

/** Letters, marks and apostrophes: what a completed word is made of (omp's `WORD_SUFFIX`). */
const WORD = /[\p{L}\p{M}']+/gu;
/** The word ending at the caret. */
const WORD_SUFFIX = /[\p{L}\p{M}']+$/u;
/** The word continues after the caret: nothing to complete. */
const WORD_CONTINUES = /^[\p{L}\p{M}']/u;
/** The shortest prefix completed, and the shortest completion offered. */
const MIN_PREFIX = 2;
const MIN_SUFFIX = 1;
/** A word seen fewer times than this, never after the previous word, is not offered. */
const MIN_COUNT = 2;

/** The word at a caret and what comes before it. */
export interface WordQuery {
  prefix: string;
  /** The word before it on the same sentence, lowercased; `undefined` at a sentence start. */
  previous: string | undefined;
}

/**
 * The query at `cursor` (UTF-16 index), gated like omp's composer: only at a line end, after a word of prose — not in
 * a slash command, inline code, a code fence, a path or an identifier.
 */
export function wordQueryAt(text: string, cursor: number): WordQuery | undefined {
  const after = text.slice(cursor);
  if (after !== "" && !after.startsWith("\n")) return undefined;
  if (WORD_CONTINUES.test(after)) return undefined;
  const before = text.slice(0, cursor);
  const lineStart = before.lastIndexOf("\n") + 1;
  const line = before.slice(lineStart);
  const match = WORD_SUFFIX.exec(line);
  if (match === null || match[0].length < MIN_PREFIX) return undefined;
  if ((before.match(/```/g)?.length ?? 0) % 2 === 1) return undefined;
  if ((line.match(/`/g)?.length ?? 0) % 2 === 1) return undefined;
  if (lineStart === 0 && line.startsWith("/")) return undefined;
  const start = line.length - match[0].length;
  // Part of a path, an identifier or a number: not prose.
  if (start > 0 && /[\w/.\\@#$~-]/.test(line[start - 1] ?? "")) return undefined;
  const words =
    line
      .slice(0, start)
      .split(/[.!?]\s/)
      .at(-1)
      ?.match(WORD) ?? [];
  return { prefix: match[0], previous: words.at(-1)?.toLowerCase() };
}

/** The counts of one word, by its lowercased form. */
interface WordStats {
  /** The form the user wrote most recently. */
  form: string;
  count: number;
  accepted: number;
  rejected: number;
}

export class WordModel {
  readonly #words = new Map<string, WordStats>();
  /** `previous word → next word → count`, lowercased. */
  readonly #follows = new Map<string, Map<string, number>>();

  /** Learns the words of `text` (a message the user wrote). */
  learn(text: string): void {
    for (const sentence of text.split(/[.!?\n]+/)) {
      let previous: string | undefined;
      for (const form of sentence.match(WORD) ?? []) {
        const key = form.toLowerCase();
        const stats = this.#stats(key, form);
        stats.form = form;
        stats.count += 1;
        if (previous !== undefined) {
          const next = this.#follows.get(previous) ?? new Map<string, number>();
          next.set(key, (next.get(key) ?? 0) + 1);
          this.#follows.set(previous, next);
        }
        previous = key;
      }
    }
  }

  /** The user accepted (`true`) or typed past (`false`) the completion making `word`. */
  feedback(word: string, accepted: boolean): void {
    const stats = this.#stats(word.toLowerCase(), word);
    if (accepted) stats.accepted += 1;
    else stats.rejected += 1;
  }

  /** Sets the feedback counts kept from earlier runs. */
  restore(word: string, accepted: number, rejected: number): void {
    const stats = this.#stats(word.toLowerCase(), word);
    stats.accepted = accepted;
    stats.rejected = rejected;
  }

  /** The feedback counts of `word`. */
  counts(word: string): { accepted: number; rejected: number } {
    const stats = this.#words.get(word.toLowerCase());
    return { accepted: stats?.accepted ?? 0, rejected: stats?.rejected ?? 0 };
  }

  /** The characters completing `query.prefix`, in the case it was typed; `null` when no word is likely enough. */
  complete(query: WordQuery): string | null {
    const prefix = query.prefix.toLowerCase();
    const follows = query.previous === undefined ? undefined : this.#follows.get(query.previous);
    let best: { stats: WordStats; score: number } | undefined;
    for (const [key, stats] of this.#words) {
      if (!key.startsWith(prefix) || key.length - prefix.length < MIN_SUFFIX) continue;
      const after = follows?.get(key) ?? 0;
      if (after === 0 && stats.count + stats.accepted < MIN_COUNT) continue;
      const score = after * 10 + stats.count + stats.accepted * 5 - stats.rejected * 3;
      if (score <= 0) continue;
      if (best === undefined || score > best.score) best = { stats, score };
    }
    if (best === undefined) return null;
    const suffix = best.stats.form.slice(query.prefix.length);
    // Typed in capitals: complete in capitals.
    return query.prefix === query.prefix.toUpperCase() && query.prefix.length > 1 ? suffix.toUpperCase() : suffix;
  }

  #stats(key: string, form: string): WordStats {
    let stats = this.#words.get(key);
    if (stats === undefined) {
      stats = { form, count: 0, accepted: 0, rejected: 0 };
      this.#words.set(key, stats);
    }
    return stats;
  }
}
