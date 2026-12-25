/** DMN-1818..1821. Authority is the daemon's SQLite transaction, never a Git checkout.
 * Inspecting an earlier generation or a sibling cannot name a row. A per-key last-write index guards
 * inverses even through ABA. Reads of history page only the small headers, never all prior documents.
 */
import type { Database } from "bun:sqlite";
import { decode } from "@omfp/core";
import {
  OverlayDocument,
  OverlayEntry,
  OverlayId,
  type OverlayPreview,
  type OverlayProposal,
  type OverlayQuery,
  type PaletteData,
  presetRevision,
} from "@omfp/protocol";
import type { KernelContext, Principal } from "../../kernel/context.ts";
import { ulid } from "../../kernel/ids.ts";
import { RpcFailure } from "../../rpc.ts";
import { applyLayer, differences, inverse } from "./declarations.ts";

export interface Revision {
  readonly ordinal: number;
  readonly generation: string;
  readonly entry: OverlayEntry;
  readonly document: OverlayDocument;
  readonly palette: string;
}
interface Row {
  ordinal: number;
  generation: string;
  revision: string;
  header: string;
  data: string;
  palette: string;
}
function damaged(): never {
  throw new RpcFailure(
    "conflict",
    "The workspace change history is incomplete or unreadable. No declarations were overwritten. Restore a known good backup before editing.",
    { reason: "invalid_overlay" },
  );
}
function stored<T>(read: decode.Decoder<T>, text: string, limit: number): T {
  if (typeof text !== "string" || text.length > limit) return damaged();
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (e) {
    if (e instanceof SyntaxError) return damaged();
    throw e;
  }
  return decode.decodeOrUndefined(read, value) ?? damaged();
}
function header(row: Pick<Row, "header" | "revision">) {
  const e = stored(OverlayEntry, row.header, 2048);
  return e.revision === row.revision ? e : damaged();
}
function checked(row: Row): Revision {
  const entry = header(row);
  const generation = decode.decodeOrUndefined(OverlayId, row.generation) ?? damaged();
  const palette = decode.decodeOrUndefined(presetRevision, row.palette) ?? damaged();
  if (
    !Number.isSafeInteger(row.ordinal) ||
    row.ordinal < 1 ||
    (row.ordinal === 1) !== (entry.parent === null) ||
    (row.ordinal === 1) !== (generation === entry.revision)
  )
    return damaged();
  return Object.freeze({
    ordinal: row.ordinal,
    generation,
    entry,
    document: stored(OverlayDocument, row.data, 66000),
    palette,
  });
}
function author(p: Principal): OverlayEntry["actor"] {
  return p.kind === "agent" ? Object.freeze({ kind: p.kind, threadId: p.threadId }) : Object.freeze({ kind: p.kind });
}
const fields = "ordinal,generation,revision,substr(header,1,2049) AS header,substr(data,1,66001) AS data,palette";
const messages = { apply: "Updated workspace items", revert: "Stepped back a workspace change" };
export class Journal {
  readonly #db: Database;
  constructor(k: KernelContext) {
    k.store.migrate("workspace_overlays", [
      "CREATE TABLE overlay_history(workspace_id TEXT NOT NULL,ordinal INTEGER NOT NULL,generation TEXT NOT NULL,revision TEXT NOT NULL,header TEXT NOT NULL,data TEXT NOT NULL,palette TEXT NOT NULL,git_oid TEXT,PRIMARY KEY(workspace_id,ordinal),UNIQUE(workspace_id,revision))",
      "CREATE TABLE overlay_last(workspace_id TEXT NOT NULL,kind TEXT NOT NULL,name TEXT NOT NULL,ordinal INTEGER NOT NULL,PRIMARY KEY(workspace_id,kind,name))",
      "CREATE UNIQUE INDEX overlay_commits ON overlay_history(workspace_id,git_oid) WHERE git_oid IS NOT NULL",
    ]);
    this.#db = k.store.db;
    k.workspaces.onRemoved(({ id }) =>
      this.#db
        .transaction(() => {
          this.#db.query("DELETE FROM overlay_last WHERE workspace_id=?").run(id);
          this.#db.query("DELETE FROM overlay_history WHERE workspace_id=?").run(id);
        })
        .immediate(),
    );
  }
  latest(id: string) {
    const row = this.#db
      .query<Row, [string]>(`SELECT ${fields} FROM overlay_history WHERE workspace_id=? ORDER BY ordinal DESC LIMIT 1`)
      .get(id);
    return row ? checked(row) : undefined;
  }
  #revision(id: string, revision: string) {
    const row = this.#db
      .query<Row, [string, string]>(`SELECT ${fields} FROM overlay_history WHERE workspace_id=? AND revision=?`)
      .get(id, revision);
    if (!row)
      throw new RpcFailure(
        "not_found",
        "Unknown revision in this workspace. Nothing changed. Inspect recent changes and select a revision from this workspace.",
      );
    return checked(row);
  }
  #prior(id: string, entry: Revision) {
    if (!entry.entry.parent) return undefined;
    const row = this.#db
      .query<Row, [string, number]>(`SELECT ${fields} FROM overlay_history WHERE workspace_id=? AND ordinal=?`)
      .get(id, entry.ordinal - 1);
    if (!row || row.revision !== entry.entry.parent || row.generation !== entry.generation) return damaged();
    return checked(row);
  }
  #append(
    id: string,
    old: Revision | undefined,
    document: OverlayDocument,
    palette: string,
    actor: OverlayEntry["actor"],
    summary: string,
    revision: string,
    reverts?: string,
  ) {
    const ordinal = (old?.ordinal ?? 0) + 1;
    const generation = old?.generation ?? revision;
    const entry = OverlayEntry({
      revision,
      parent: old?.entry.revision ?? null,
      time: Date.now(),
      actor,
      summary,
      ...(reverts && { reverts }),
    });
    this.#db
      .query(
        "INSERT INTO overlay_history(workspace_id,ordinal,generation,revision,header,data,palette) VALUES (?,?,?,?,?,?,?)",
      )
      .run(id, ordinal, generation, revision, JSON.stringify(entry), JSON.stringify(document), palette);
    if (old) {
      const touch = this.#db.query(
        "INSERT INTO overlay_last(workspace_id,kind,name,ordinal) VALUES(?,?,?,?) ON CONFLICT(workspace_id,kind,name) DO UPDATE SET ordinal=excluded.ordinal",
      );
      for (const item of differences(old.document, document)) touch.run(id, item.kind, item.id, ordinal);
    }
    return Object.freeze({ ordinal, generation, entry, document, palette });
  }
  /** A rolled-back daemon can only change the old palette. Adopt its newer projection without losing panels. */
  ensure(id: string, current: PaletteData) {
    const old = this.latest(id);
    if (!old)
      return this.#append(
        id,
        undefined,
        OverlayDocument({ version: 1, actions: current.actions, panels: [] }),
        current.revision,
        { kind: "seed" },
        "Initial workspace settings",
        ulid(),
      );
    if (old.palette === current.revision) {
      if (!Bun.deepEquals(old.document.actions, current.actions)) return damaged();
      return old;
    }
    if (
      current.revision === "initial" ||
      this.#db.query("SELECT 1 FROM overlay_history WHERE workspace_id=? AND revision=?").get(id, current.revision)
    )
      return damaged();
    return this.#append(
      id,
      old,
      Object.freeze({ ...old.document, actions: current.actions }),
      current.revision,
      { kind: "legacy" },
      "Imported palette changes from an earlier version",
      current.revision,
    );
  }
  palette(id: string, old: Revision, next: PaletteData, principal: Principal, summary: string) {
    return this.#append(
      id,
      old,
      Object.freeze({ ...old.document, actions: next.actions }),
      next.revision,
      author(principal),
      summary,
      next.revision,
    );
  }
  #undo(id: string, old: Revision, revision: string) {
    const target = this.#revision(id, revision);
    const prior = this.#prior(id, target);
    if (!prior)
      throw new RpcFailure(
        "conflict",
        "The initial workspace settings have no predecessor. Nothing changed. Pick a later revision.",
      );
    const changes = differences(prior.document, target.document);
    const last = this.#db.query<{ ordinal: number }, [string, string, string]>(
      "SELECT ordinal FROM overlay_last WHERE workspace_id=? AND kind=? AND name=?",
    );
    for (const { kind, id: name } of changes) {
      const at = last.get(id, kind, name)?.ordinal;
      if (at === undefined || at < target.ordinal) return damaged();
      if (at !== target.ordinal)
        throw new RpcFailure(
          "conflict",
          `The ${kind} “${name}” changed again after this revision. Nothing changed. Inspect the newer edit before stepping back.`,
          { reason: "newer_change", kind, name },
        );
    }
    return inverse(old.document, prior.document, changes);
  }
  preview(old: Revision, { workspaceId, expected, change }: OverlayProposal): OverlayPreview {
    if (old.entry.revision !== expected)
      throw new RpcFailure(
        "conflict",
        "The workspace changed. Nothing was overwritten. Inspect the latest head and preview again.",
      );
    const document =
      change.kind === "apply" ? applyLayer(old.document, change) : this.#undo(workspaceId, old, change.revision);
    const changes = differences(old.document, document);
    if (!changes.length)
      throw new RpcFailure(
        "conflict",
        "This proposal makes no changes. The workspace already has these values. Inspect the latest revision.",
      );
    return Object.freeze({ head: expected, document, changes });
  }
  commit(old: Revision, proposal: OverlayProposal, principal: Principal) {
    const { document, changes } = this.preview(old, proposal);
    const { change, workspaceId, summary } = proposal;
    const revision = ulid();
    const palette = changes.some((i) => i.kind === "action") ? revision : old.palette;
    return this.#append(
      workspaceId,
      old,
      document,
      palette,
      author(principal),
      summary ?? messages[change.kind],
      revision,
      change.kind === "revert" ? change.revision : undefined,
    );
  }
  inspect(head: Revision, { workspaceId: id, revision, before }: OverlayQuery) {
    const selected = revision ? this.#revision(id, revision) : head;
    const prior = this.#prior(id, selected);
    const limit = before ? this.#revision(id, before).ordinal : head.ordinal + 1;
    const rows = this.#db
      .query<Pick<Row, "header" | "revision">, [string, number]>(
        "SELECT revision,substr(header,1,2049) AS header FROM overlay_history WHERE workspace_id=? AND ordinal<? ORDER BY ordinal DESC LIMIT 11",
      )
      .all(id, limit);
    const history = Object.freeze(rows.slice(0, 10).map(header));
    return Object.freeze({
      head: head.entry.revision,
      selected: selected.entry,
      document: selected.document,
      changes: prior ? differences(prior.document, selected.document) : Object.freeze([]),
      history,
      ...(rows.length > 10 && { before: history[9]?.revision ?? damaged() }),
    });
  }
  /** Projection only. Match both generation and revision after asynchronous filesystem work. */
  cursor(id: string, generation: string, commit: string) {
    return this.#db
      .query<{ ordinal: number }, [string, string, string]>(
        "SELECT ordinal FROM overlay_history WHERE workspace_id=? AND generation=? AND git_oid=?",
      )
      .get(id, generation, commit)?.ordinal;
  }
  /** A batch can include more recent work than a caller observed. Return its own recorded object only
   * once the published tip covers this exact ordinal, revision and generation. */
  published(id: string, row: Revision, tip: string) {
    return this.#db
      .query<{ git_oid: string | null }, [string, string, number, string, string]>(
        `SELECT item.git_oid FROM overlay_history item
        JOIN overlay_history head ON head.workspace_id=item.workspace_id AND head.generation=item.generation
        WHERE item.workspace_id=? AND item.generation=? AND item.ordinal=? AND item.revision=?
        AND head.git_oid=? AND head.ordinal>=item.ordinal`,
      )
      .get(id, row.generation, row.ordinal, row.entry.revision, tip)?.git_oid;
  }
  page(id: string, generation: string, after: number, through: number) {
    return Object.freeze(
      this.#db
        .query<Row, [string, string, number, number]>(
          "SELECT " +
            fields +
            " FROM overlay_history WHERE workspace_id=? AND generation=? AND ordinal>? AND ordinal<=? ORDER BY ordinal LIMIT 16",
        )
        .all(id, generation, after, through)
        .map(checked),
    );
  }
  remember(id: string, generation: string, rows: readonly Revision[], commits: readonly string[]) {
    const save = this.#db.query(
      "UPDATE overlay_history SET git_oid=? WHERE workspace_id=? AND generation=? AND revision=? AND (git_oid IS NULL OR git_oid=?)",
    );
    return this.#db
      .transaction(() => {
        for (const [index, row] of rows.entries()) {
          const oid = commits[index];
          if (!oid || save.run(oid, id, generation, row.entry.revision, oid).changes !== 1) return damaged();
        }
      })
      .immediate();
  }
}
