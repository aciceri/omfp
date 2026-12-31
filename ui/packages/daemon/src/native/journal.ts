/**
 * The native agent keeps its own session. This projection supplies cold window history and an exclusive
 * dispatch receipt. A missing completion survives worker or daemon loss (DMN-1734). Cold and resumed
 * readers validate one row at a time in the same SQLite snapshot (DMN-2116).
 */
import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { type AgentMessage, activity, decode, type ThreadEvent } from "@omfp/core";
import { EFFECT_UNKNOWN } from "@omfp/protocol";
import { readSavedMessage } from "../capability.ts";
import { RpcFailure } from "../rpc.ts";
import { nativeRefusal, UnresolvedTurn } from "./resources.ts";

export interface Owner {
  readonly sessionDir: string;
  readonly threadId: string;
  readonly revision: string;
}
const sessionFile = (owner: Owner) => join(owner.sessionDir, "native.sqlite");
const Session = decode.where(decode.str, (id) => id.length > 0 && id.length <= 256);
const Receipt = decode.struct({
  session: decode.maybe(Session),
  pending: decode.where(decode.int, (n) => n === 0 || n === 1),
});

export function createJournal(owner: Owner) {
  mkdirSync(owner.sessionDir, { recursive: true });
  using db = new Database(sessionFile(owner), { create: true, strict: true });
  // A window can subscribe between the last answer and its terminal receipt. Its read must not block that write.
  db.run("PRAGMA journal_mode = WAL");
  db.transaction(() => {
    db.run(
      "CREATE TABLE receipt (id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER, thread TEXT, revision TEXT, session TEXT, pending INTEGER NOT NULL)",
    );
    db.run("CREATE TABLE messages (seq INTEGER PRIMARY KEY, message TEXT NOT NULL)");
    db.query("INSERT INTO receipt VALUES (1,1,?,?,NULL,0)").run(owner.threadId, owner.revision);
  })();
}

export function openJournal(owner: Owner) {
  const file = sessionFile(owner);
  const db = new Database(file, { readwrite: true, strict: true });
  const state = () => {
    const row = db
      .query("SELECT session,pending FROM receipt WHERE id=1 AND version=1 AND thread=? AND revision=?")
      .get(owner.threadId, owner.revision);
    const receipt = decode.decodeOrUndefined(Receipt, row);
    if (!receipt)
      throw new RpcFailure(
        "conflict",
        "The native transcript needs its original owner and format. No session was opened. Restore this thread's journal.",
      );
    return receipt;
  };
  try {
    db.run("PRAGMA synchronous = FULL");
    state();
  } catch (error) {
    db.close();
    throw error;
  }
  const resume = () => {
    const receipt = state();
    if (receipt.pending) throw new UnresolvedTurn("journal");
    return receipt.session ?? undefined;
  };
  const claim = db.transaction((session: string) => {
    const prior = resume();
    if (prior !== undefined && prior !== session)
      throw new RpcFailure(
        "conflict",
        "Only the original native session can accept this prompt. Nothing was sent. Check the selected thread.",
      );
    db.query("UPDATE receipt SET pending=1,session=? WHERE id=1").run(Session(session));
    return prior;
  });
  const settle = (id: string, session: string | undefined) => {
    if (
      db.query("UPDATE receipt SET pending=0,session=? WHERE id=1 AND session=? AND pending=1").run(session ?? null, id)
        .changes !== 1
    )
      throw new RpcFailure(
        "conflict",
        "The native turn lost its pending receipt. Work may have run. Check the original session before continuing.",
        EFFECT_UNKNOWN,
      );
  };
  const transcript = (session: string) => {
    const messages: AgentMessage[] = [];
    const rows = db.query<{ seq: number; message: string }, []>("SELECT seq,message FROM messages ORDER BY seq");
    for (const row of rows.iterate()) {
      try {
        messages.push(readSavedMessage(row.message));
      } catch (error) {
        if (!(error instanceof SyntaxError || error instanceof decode.Invalid)) throw error;
        throw new RpcFailure(
          "internal",
          `Cannot restore native message ${row.seq}. The transcript was left unchanged. Check the saved journal.`,
          { seq: row.seq, reason: error instanceof SyntaxError ? "invalid_json" : "invalid_message" },
        );
      }
    }
    Object.freeze(messages);
    return Object.freeze({
      kind: "history" as const,
      session: Object.freeze({ session_id: session, session_file: `omfp:thread/${owner.threadId}`, resumed: true }),
      messages,
    });
  };
  let emitted = false;
  return {
    [Symbol.dispose]() {
      db.close();
    },
    resume,
    history: db.transaction(() => {
      const { session } = state();
      return session ? transcript(session) : undefined;
    }),
    resumeHistory: db.transaction((session: string) => {
      if (resume() !== session)
        throw new RpcFailure(
          "conflict",
          "The worker did not resume the original native session. No history was replaced. Check the saved thread.",
        );
      return transcript(session);
    }),
    note(event: ThreadEvent) {
      const step = activity(event);
      if (step?.type !== "message_end") return;
      emitted = true;
      db.query("INSERT INTO messages(message) VALUES(?)").run(JSON.stringify(step.message));
    },
    async run(id: string, send: () => Promise<void>) {
      const prior = claim.immediate(id);
      emitted = false;
      try {
        await send();
      } catch (error) {
        if (!emitted && nativeRefusal(error)) settle(id, prior);
        throw error;
      }
      settle(id, id);
    },
  };
}
