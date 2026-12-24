/** DMN-1800. Only unopened incoming drafts hold text. Both machines store their own end of a link. */
import { randomBytes } from "node:crypto";
import { decode } from "@omfp/core";
import { HandoffId, HandoffText, Offer, ProfileName } from "@omfp/protocol";
import type { Clock } from "../features/jobs/clock.ts";
import type { FeatureStore } from "../kernel/context.ts";
import { RpcFailure } from "../rpc.ts";
import { type Pairing, stamp } from "./pairing.ts";

const day = 24 * 60 * 60 * 1000;
const migrations = [
  `CREATE TABLE chat_handoffs (
 id TEXT PRIMARY KEY, workspaceId TEXT NOT NULL, revision TEXT NOT NULL,
 digest TEXT NOT NULL, at INTEGER NOT NULL, state TEXT NOT NULL, threadId TEXT, prompt TEXT, grantKey TEXT,
 CHECK (
  (state='draft' AND threadId IS NULL AND prompt IS NOT NULL AND grantKey IS NOT NULL) OR
  (state='closed' AND threadId IS NULL AND prompt IS NULL AND grantKey IS NULL) OR
  (state IN ('sent','sending','received') AND threadId IS NOT NULL AND prompt IS NULL AND grantKey IS NULL)
 )
)`,
];
const { struct, oneOf } = decode;
const base = { id: HandoffId, workspaceId: ProfileName, revision: Offer, at: decode.int, digest: Offer };
const Heading = struct({ id: HandoffId, workspaceId: ProfileName, revision: Offer, at: decode.int });
const Draft = struct({ ...base, state: oneOf(["draft"]), prompt: HandoffText, grantKey: Offer });
const Link = struct({ ...base, state: oneOf(["sent", "received", "sending"]), threadId: ProfileName });
const Row = decode.tagged("state", {
  draft: Draft,
  sent: Link,
  sending: Link,
  received: Link,
  closed: struct({ ...base, state: oneOf(["closed"]) }),
});
export type Draft = Readonly<decode.Of<typeof Draft>>;
export const expires = (draft: Draft) => draft.at + day;
export function unavailable(): never {
  throw new RpcFailure(
    "conflict",
    "This handoff is no longer available. Open the inbox or the original chat to check the current link.",
  );
}

export class Mailbox {
  readonly #db;
  readonly #clock;
  #cancel?: () => void;
  constructor(store: FeatureStore, clock: Clock) {
    store.migrate("chat_handoffs", migrations);
    this.#db = store.db;
    this.#clock = clock;
    this.#expire();
  }
  close() {
    this.#cancel?.();
  }
  #expire() {
    const db = this.#db;
    db.query("UPDATE chat_handoffs SET state='closed',prompt=NULL,grantKey=NULL WHERE state='draft' AND at<=?").run(
      this.#clock.now() - day,
    );
    // A retired id keeps a bounded duplicate receipt, without retaining its prompt.
    db.query(
      "DELETE FROM chat_handoffs WHERE rowid IN (SELECT rowid FROM chat_handoffs WHERE state!='draft' ORDER BY rowid DESC LIMIT -1 OFFSET 256)",
    ).run();
    this.#cancel?.();
    const next = db
      .query<{ at: number }, []>("SELECT at FROM chat_handoffs WHERE state='draft' ORDER BY at LIMIT 1")
      .get();
    if (next) this.#cancel = this.#clock.at(next.at + day, () => this.#expire());
  }
  get(id: string): Readonly<decode.Of<typeof Row>> | undefined {
    const row = this.#db.query("SELECT * FROM chat_handoffs WHERE id=?").get(id);
    if (!row) return;
    const entry = Row(row);
    if (entry.state === "draft" && expires(entry) <= this.#clock.now()) {
      this.#expire();
      return this.get(id);
    }
    return Object.freeze(entry);
  }
  pending() {
    return this.#db
      .query(
        "SELECT id,workspaceId,revision,at FROM chat_handoffs WHERE state='draft' AND at>? ORDER BY rowid DESC LIMIT 64",
      )
      .all(this.#clock.now() - day)
      .map((r) => Object.freeze(Heading(r)));
  }
  links(workspace: string, thread: string) {
    return this.#db
      .query(
        "SELECT * FROM chat_handoffs WHERE workspaceId=? AND threadId=? AND state!='sending' ORDER BY rowid DESC LIMIT 32",
      )
      .all(workspace, thread)
      .map((r) => Object.freeze(Link(r)));
  }
  /** Record a local thread before the network call so a missing reply cannot strand the return link. */
  record(pair: Pairing, workspace: string, id: string, prompt: string, thread?: string) {
    const { revision } = pair;
    const digest = stamp(revision, id, prompt);
    const old = this.get(id);
    if (old) {
      const source = old.state === "sending" || old.state === "sent" ? old.threadId : undefined;
      if (old.revision !== revision || old.workspaceId !== workspace || old.digest !== digest || source !== thread)
        throw new RpcFailure(
          "conflict",
          "This handoff already has different contents. Review the text and start a new handoff.",
        );
      return old.state === "sent";
    }
    if (!thread && !this.#room(revision))
      throw new RpcFailure("limit_reached", "The inbox is full. Review pending drafts before sending more.");
    this.#db
      .query(
        "INSERT INTO chat_handoffs(id,workspaceId,revision,digest,at,state,threadId,prompt,grantKey) VALUES(?,?,?,?,?,?,?,?,?)",
      )
      .run(
        id,
        workspace,
        revision,
        digest,
        this.#clock.now(),
        thread ? "sending" : "draft",
        thread ?? null,
        thread ? null : prompt,
        thread ? null : randomBytes(32).toString("hex"),
      );
    this.#expire();
    return false;
  }
  confirmed(id: string, revision: string) {
    this.#db
      .query("UPDATE chat_handoffs SET state='sent' WHERE id=? AND revision=? AND state='sending'")
      .run(id, revision);
  }
  #room(revision: string) {
    const waiting = this.pending();
    return waiting.length < 64 && waiting.filter((d) => d.revision === revision).length < 8;
  }
  /** Only the first-prompt owner's guaranteed pre-send rollback can restore this draft. */
  reopen(draft: Draft, threadId: string) {
    if (expires(draft) <= this.#clock.now() || !this.#room(draft.revision)) return;
    this.#db
      .query(
        "UPDATE chat_handoffs SET state='draft',threadId=NULL,prompt=?,grantKey=? WHERE id=? AND threadId=? AND state='received'",
      )
      .run(draft.prompt, randomBytes(32).toString("hex"), draft.id, threadId);
    this.#expire();
  }
  finish(draft: Draft, threadId: string | null) {
    const change = this.#db
      .query(
        "UPDATE chat_handoffs SET state=?,prompt=NULL,grantKey=NULL,threadId=? WHERE id=? AND state='draft' AND grantKey=? AND at>?",
      )
      .run(threadId ? "received" : "closed", threadId, draft.id, draft.grantKey, this.#clock.now() - day);
    if (change.changes !== 1) unavailable();
    this.#expire();
  }
}
