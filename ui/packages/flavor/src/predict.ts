/**
 * Word completion for the composer (UI-175..UI-177): the workspace methods `prompts.predict_word` and
 * `prompts.predict_word_feedback`, which the core composer calls through `workspace.call` once the workspace declares
 * them. `prompts.predict_word` completes the word at the caret from a word model (`predict/ngram.ts`, the role of
 * omp's `ngram` engine) of the prompts the user sent from a window, as the daemon's prompt history keeps them
 * (`prompts.history`, read with `ctx.call`; at most its newest 1,000): each request first learns the prompts sent
 * since the last one, at most `learnChars` characters (the rest on later requests); no thread's transcript is ever
 * read, and neither a model nor a credential is needed. `prompts.predict_word_feedback` records a shown completion
 * accepted or typed past; the counts are kept in a SQLite database of the plugin's `ctx.dataDir` (`predict.sqlite`)
 * and weigh later answers. Workspace hosts only (`inject: ["omfp"]`).
 */

import { Database } from "bun:sqlite";
import { join } from "node:path";
import type { Empty, PredictedWord, PromptHistoryEntry } from "@omfp/protocol";
import { type Context, RpcFailure } from "../../daemon/src/workspace/api.ts";
import { MAX_LEARNED_CHARS, WordModel, wordQueryAt } from "./predict/ngram.ts";

/** What `predict` takes. */
export interface PredictOptions {
  /** Characters of newly sent prompts one request learns at most (whole prompts); default 64,000. */
  learnChars?: number;
}

const DEFAULT_LEARN_CHARS = 64_000;
/** The prompt history keeps this many prompts at most (`prompts.history`'s largest `limit`). */
const HISTORY_LIMIT = 1000;
/** The first page read past the newest known prompt, before the whole history. */
const FIRST_PAGE = 16;

const SCHEMA = `CREATE TABLE IF NOT EXISTS predict_feedback (
  word TEXT PRIMARY KEY,
  accepted INTEGER NOT NULL,
  rejected INTEGER NOT NULL
)`;

export function predict(ctx: Context, options: PredictOptions = {}): void {
  const learnChars = options.learnChars ?? DEFAULT_LEARN_CHARS;
  if (!Number.isInteger(learnChars) || learnChars < 1) {
    throw new TypeError("predict: `learnChars` must be a whole number, at least 1");
  }
  const db = new Database(join(ctx.dataDir, "predict.sqlite"), { create: true, strict: true });
  ctx.effect(() => () => db.close(), "predict.sqlite");
  db.run("PRAGMA busy_timeout = 5000");
  db.run(SCHEMA);
  const model = new WordModel();
  for (const row of db
    .query<{ word: string; accepted: number; rejected: number }, []>(
      "SELECT word, accepted, rejected FROM predict_feedback",
    )
    .all()) {
    model.restore(row.word, row.accepted, row.rejected);
  }
  const keep = db.query<unknown, [string, number, number]>(
    `INSERT INTO predict_feedback (word, accepted, rejected) VALUES (?1, ?2, ?3)
     ON CONFLICT (word) DO UPDATE SET accepted = ?2, rejected = ?3`,
  );
  const history = new History((limit) => ctx.call("prompts.history", { limit }).then((page) => page.prompts));

  ctx.methods.define("prompts.predict_word", async (raw): Promise<PredictedWord> => {
    const { text, cursor } = textCursor("prompts.predict_word", raw);
    const query = wordQueryAt(text, cursor);
    if (query === undefined) return { suffix: null };
    await history.learn(model, learnChars);
    return { suffix: model.complete(query) };
  });
  ctx.methods.define("prompts.predict_word_feedback", (raw): Empty => {
    const method = "prompts.predict_word_feedback";
    const { text, cursor } = textCursor(method, raw);
    const { suggestion, accepted } = raw as Record<string, unknown>;
    if (typeof suggestion !== "string") throw invalid(method, "`suggestion` must be a string");
    if (typeof accepted !== "boolean") throw invalid(method, "`accepted` must be a boolean");
    const query = wordQueryAt(text, cursor);
    if (query === undefined || suggestion === "") throw invalid(method, "no completion applies at this caret");
    const word = query.prefix + suggestion;
    model.feedback(word, accepted);
    const counts = model.counts(word);
    keep.run(word.toLowerCase(), counts.accepted, counts.rejected);
    return {};
  });
}

/**
 * What the model learned of the prompt history: the newest prompt read (its time and the texts sent in that same
 * millisecond) and the prompts read but not yet learned, oldest first. One read at a time.
 */
class History {
  #newest: { at: number; texts: Set<string> } | undefined;
  readonly #pending: string[] = [];
  #reading: Promise<void> | undefined;

  constructor(private readonly read: (limit: number) => Promise<PromptHistoryEntry[]>) {}

  /** Reads the prompts sent since the last read, then learns pending ones into `model`, at most `budget` chars. */
  async learn(model: WordModel, budget: number): Promise<void> {
    this.#reading ??= this.#readNew().finally(() => {
      this.#reading = undefined;
    });
    await this.#reading;
    let left = budget;
    while (left > 0) {
      const text = this.#pending.shift();
      if (text === undefined) break;
      model.learn(text);
      left -= Math.min(text.length, MAX_LEARNED_CHARS);
    }
  }

  /** Queues the prompts newer than the newest read: one prompt asked first, more only when it is new. */
  async #readNew(): Promise<void> {
    const known = this.#newest;
    let fresh: PromptHistoryEntry[] = [];
    for (const limit of known === undefined ? [HISTORY_LIMIT] : [1, FIRST_PAGE, HISTORY_LIMIT]) {
      const page = await this.read(limit);
      const unseen = page.findIndex((entry) => !this.#isNew(entry));
      fresh = unseen < 0 ? page : page.slice(0, unseen);
      // Reached what was read before, or the history's start.
      if (unseen >= 0 || page.length < limit) break;
    }
    if (fresh.length === 0) return;
    const newestAt = fresh[0]?.at ?? 0;
    const texts = known?.at === newestAt ? known.texts : new Set<string>();
    for (const entry of fresh) if (entry.at === newestAt) texts.add(entry.text);
    this.#newest = { at: newestAt, texts };
    for (const entry of fresh.toReversed()) this.#pending.push(entry.text);
  }

  #isNew(entry: PromptHistoryEntry): boolean {
    const known = this.#newest;
    return known === undefined || entry.at > known.at || (entry.at === known.at && !known.texts.has(entry.text));
  }
}

/** The text and caret of a request; `bad_request` unless the caret is a UTF-16 index within the text. */
function textCursor(method: string, raw: unknown): { text: string; cursor: number } {
  if (typeof raw !== "object" || raw === null) throw invalid(method, "params must be an object");
  const { text, cursor } = raw as Record<string, unknown>;
  if (typeof text !== "string") throw invalid(method, "`text` must be a string");
  if (typeof cursor !== "number" || !Number.isInteger(cursor) || cursor < 0 || cursor > text.length) {
    throw invalid(method, "cursor must be an integer UTF-16 offset within text");
  }
  return { text, cursor };
}

function invalid(method: string, message: string): RpcFailure {
  return new RpcFailure("bad_request", `${method}: ${message}`);
}
