/**
 * Word completion in the composer (PRT-226, PRT-227, DMN-949..DMN-951): `prompts.predict_word` completes the word at
 * the caret from a word model of what the user wrote (`predict/ngram.ts`, the role of omp's `ngram` engine): every
 * user message of the daemon's threads, read once on the first request, then each new one as it is sent. It needs no
 * thread, no model and no credential, and answers in microseconds. `prompts.predict_word_feedback` records a shown
 * completion accepted or typed past; the counts are kept in the store and weigh later answers.
 */

import type { AgentMessage } from "@omfp/core";
import type { Empty, PredictedWord } from "@omfp/protocol";
import type { KernelContext } from "../kernel/context.ts";
import { Params } from "../kernel/errors.ts";
import { RpcFailure } from "../rpc.ts";
import { WordModel, wordQueryAt } from "./predict/ngram.ts";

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

/** The text the user wrote in a message; `undefined` for other messages. */
function userText(message: AgentMessage): string | undefined {
  if (message.role !== "user") return undefined;
  if (typeof message.content === "string") return message.content;
  return (message.content ?? []).flatMap((part) => (part.type === "text" && part.text ? [part.text] : [])).join("\n");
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

  // Messages sent from now on; the ones before come from the transcripts, read once.
  k.threads.onEvent((_thread, event) => {
    if (event.kind !== "pi" || event.event.type !== "message_end") return;
    const text = userText(event.event.message);
    if (text !== undefined) model.learn(text);
  });
  let loaded: Promise<void> | undefined;
  const load = () => {
    loaded ??= (async () => {
      for (const thread of k.threads.list()) {
        await thread.hydrate();
        for (const { message } of thread.state.transcript) {
          const text = userText(message);
          if (text !== undefined) model.learn(text);
        }
      }
    })();
    return loaded;
  };

  k.methods.define("prompts.predict_word", async (raw): Promise<PredictedWord> => {
    const { text, cursor } = textCursor(new Params("prompts.predict_word", raw));
    const query = wordQueryAt(text, cursor);
    if (query === undefined) return { suffix: null };
    await load();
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
