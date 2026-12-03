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
/**
 * At most this many words are kept, so memory and a completion's scan stay bounded whatever the user types (random
 * identifiers, pasted logs); past it the least used tenth goes (least seen and accepted, the oldest first).
 */
export const MAX_WORDS = 10_000;
/** At most this many words are kept as following one word; past it the least frequent quarter goes. */
export const MAX_FOLLOWERS = 16;
/**
 * At most this many characters of one text are learned (its start), so a huge paste costs bounded time and memory:
 * the vocabulary is also pruned while learning, not only after.
 */
export const MAX_LEARNED_CHARS = 16_000;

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
  /** When it was last written or given feedback, in the model's own clock. */
  seen: number;
  count: number;
  accepted: number;
  rejected: number;
}

export class WordModel {
  readonly #words = new Map<string, WordStats>();
  /** `previous word → next word → count`, lowercased. */
  readonly #follows = new Map<string, Map<string, number>>();
  #clock = 0;

  /** How many words and word pairs the model keeps. */
  get size(): { words: number; pairs: number } {
    let pairs = 0;
    for (const next of this.#follows.values()) pairs += next.size;
    return { words: this.#words.size, pairs };
  }

  /** Learns the words of `text` (a message the user wrote). */
  learn(text: string): void {
    for (const sentence of text.slice(0, MAX_LEARNED_CHARS).split(/[.!?\n]+/)) {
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
          if (next.size > MAX_FOLLOWERS) pruneFollowers(next);
        }
        previous = key;
        this.#prune();
      }
    }
  }

  /** The user accepted (`true`) or typed past (`false`) the completion making `word`. */
  feedback(word: string, accepted: boolean): void {
    const stats = this.#stats(word.toLowerCase(), word);
    if (accepted) stats.accepted += 1;
    else stats.rejected += 1;
    this.#prune();
  }

  /** Sets the feedback counts kept from earlier runs. */
  restore(word: string, accepted: number, rejected: number): void {
    const stats = this.#stats(word.toLowerCase(), word);
    stats.accepted = accepted;
    stats.rejected = rejected;
    this.#prune();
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
      stats = { form, seen: 0, count: 0, accepted: 0, rejected: 0 };
      this.#words.set(key, stats);
    }
    stats.seen = ++this.#clock;
    return stats;
  }

  /** Past {@link MAX_WORDS}, drops the least used tenth and the pairs they start (in batches: amortized). */
  #prune(): void {
    if (this.#words.size <= MAX_WORDS) return;
    const ranked = [...this.#words].sort(
      ([, a], [, b]) => a.count + a.accepted * 5 - (b.count + b.accepted * 5) || a.seen - b.seen,
    );
    for (const [key] of ranked.slice(0, this.#words.size - Math.floor(MAX_WORDS * 0.9))) {
      this.#words.delete(key);
      this.#follows.delete(key);
    }
  }
}

/** Drops the least frequent quarter of the words following one word, the oldest first among equals. */
function pruneFollowers(next: Map<string, number>): void {
  // A Map iterates in insertion order, and a stable sort keeps it among equal counts.
  const ranked = [...next].sort(([, a], [, b]) => a - b);
  for (const [key] of ranked.slice(0, next.size - Math.floor(MAX_FOLLOWERS * 0.75))) next.delete(key);
}
