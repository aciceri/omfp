/**
 * Word completion in the composer (PRT-226, PRT-227, DMN-949..DMN-951): `prompts.predict_word` completes the word at
 * the caret from a word model of what the user wrote (`predict/ngram.ts`, the role of omp's `ngram` engine): the
 * prompts the user sent from a window, as the prompt history keeps them (`history.ts`, at most its newest 1,000). Each
 * request first learns the prompts recorded since the last one, at most {@link LEARN_BUDGET} characters (the rest on
 * later requests); it never reads a thread's transcript. It needs no thread, no model and no credential. `prompts.predict_word_feedback` records a shown
 * completion accepted or typed past; the counts are kept in the store and weigh later answers.
 */

import type { Database } from "bun:sqlite";
import type { Empty, PredictedWord } from "@omfp/protocol";
import type { KernelContext } from "../kernel/context.ts";
import { Params } from "../kernel/errors.ts";
import { RpcFailure } from "../rpc.ts";
import { MAX_LEARNED_CHARS, WordModel, wordQueryAt } from "./predict/ngram.ts";

const MIGRATIONS = [
  `CREATE TABLE IF NOT EXISTS predict_feedback (
    word TEXT PRIMARY KEY,
    accepted INTEGER NOT NULL,
    rejected INTEGER NOT NULL
  )`,
];

/** The text and caret of a request; `bad_request` unless the caret is a UTF-16 index within the text. */
function textCursor(params: Params): { text: string; cursor: number } {
  const text = params.string("text");
  const cursor = params.raw("cursor");
  if (typeof cursor !== "number" || !Number.isInteger(cursor) || cursor < 0 || cursor > text.length) {
    throw params.invalid("cursor must be an integer UTF-16 offset within text");
  }
  return { text, cursor };
}

/** How many characters one request learns at most (from whole prompts, each cut at `MAX_LEARNED_CHARS`). */
const LEARN_BUDGET = 64_000;

/**
 * Learns into `model` the prompts the history recorded after `after` (a rowid: a prompt sent again gets a new one),
 * oldest first; answers the newest rowid seen. Nothing without the history's table (the feature is not installed).
 */
function learnHistory(db: Database, model: WordModel, after: number): number {
  const table = db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'prompt_history'").get();
  if (table === null) return after;
  let newest = after;
  let budget = LEARN_BUDGET;
  for (const { rowid, text } of db
    .query<{ rowid: number; text: string }, [number]>(
      "SELECT rowid, text FROM prompt_history WHERE rowid > ? ORDER BY rowid",
    )
    .iterate(after)) {
    // The rest waits for the next requests: one request does bounded work.
    if (budget <= 0) break;
    model.learn(text);
    budget -= Math.min(text.length, MAX_LEARNED_CHARS);
    newest = rowid;
  }
  return newest;
}

export function install(k: KernelContext): void {
  k.store.migrate("predict", MIGRATIONS);
  const db = k.store.db;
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

  let learned = 0;

  k.methods.define("prompts.predict_word", (raw): PredictedWord => {
    const { text, cursor } = textCursor(new Params("prompts.predict_word", raw));
    const query = wordQueryAt(text, cursor);
    if (query === undefined) return { suffix: null };
    learned = learnHistory(db, model, learned);
    return { suffix: model.complete(query) };
  });
  k.methods.define("prompts.predict_word_feedback", (raw): Empty => {
    const params = new Params("prompts.predict_word_feedback", raw);
    const { text, cursor } = textCursor(params);
    const suggestion = params.string("suggestion");
    const accepted = params.raw("accepted");
    if (typeof accepted !== "boolean") throw params.invalid("`accepted` must be a boolean");
    const query = wordQueryAt(text, cursor);
    if (query === undefined || suggestion === "") {
      throw new RpcFailure("bad_request", "no completion applies at this caret");
    }
    const word = query.prefix + suggestion;
    model.feedback(word, accepted);
    const counts = model.counts(word);
    keep.run(word.toLowerCase(), counts.accepted, counts.rejected);
    return {};
  });
}
