/** DMN-1809, DMN-1810. The legacy palette and its one undo point are a projection of the workspace journal.
 * A connected window can report a different set of commands at any time. Its report is for discovery only.
 */
import { decode } from "@omfp/core";
import {
  OverlayProposal,
  OverlayQuery,
  type OverlaySnapshot,
  type PaletteData,
  type PaletteEditParams,
  PaletteEditRequest,
  type PaletteItem,
  PaletteItems,
  PaletteListRequest,
  type PaletteOperation,
  PaletteSnapshot,
} from "@omfp/protocol";
import type { CallContext, KernelContext } from "../../kernel/context.ts";
import { ulid } from "../../kernel/ids.ts";
import { RpcFailure } from "../../rpc.ts";
import { Journal, type Revision } from "./journal.ts";
import { OverlayGit } from "./overlay-git.ts";
import { windowReportsOf } from "./windows.ts";

const initial = PaletteSnapshot({ revision: "initial", actions: [], canUndo: false });
const saved = decode.exact(decode.struct({ current: PaletteSnapshot, previous: PaletteItems }));

function update(
  { change }: PaletteEditParams,
  actions: readonly PaletteItem[],
  previous: readonly PaletteItem[] | undefined,
) {
  switch (change.kind) {
    case "reset":
      return Object.freeze([]);
    case "undo":
      if (!previous)
        throw new RpcFailure(
          "conflict",
          "There is no palette edit to undo. Nothing changed. List the current actions.",
        );
      return previous;
    case "remove": {
      const remaining = actions.filter((a) => a.id !== change.id);
      if (remaining.length === actions.length)
        throw new RpcFailure(
          "not_found",
          "There is no action with that ID. Nothing changed. List the workspace palette and check the ID.",
        );
      return Object.freeze(remaining);
    }
    case "put": {
      const action = change.action;
      const candidate = actions.some((a) => a.id === action.id)
        ? actions.map((a) => (a.id === action.id ? action : a))
        : [...actions, action];
      const accepted = decode.decodeOrUndefined(PaletteItems, candidate);
      if (!accepted)
        throw new RpcFailure(
          "conflict",
          "The palette has a shortcut conflict or exceeds its limit. Nothing changed. Use distinct sequences and at most 64 actions within 32,768 JSON code units.",
        );
      return accepted;
    }
  }
}

function requireScope(k: KernelContext, { principal }: CallContext, workspaceId: string) {
  if (
    (principal.kind === "workspace" && principal.workspaceId !== workspaceId) ||
    (principal.kind === "agent" && k.threads.get(principal.threadId)?.workspace.id !== workspaceId)
  )
    throw new RpcFailure(
      "unauthorized",
      "Workspace changes only reach the caller's workspace. Nothing changed. Choose that workspace.",
    );
  k.workspaces.require(workspaceId);
}
function paletteSummary(change: PaletteOperation) {
  switch (change.kind) {
    case "put":
      return `Saved command “${change.action.title}”`;
    case "remove":
      return `Removed command “${change.id}”`;
    case "reset":
      return "Reset custom commands";
    case "undo":
      return "Undid the last palette change";
  }
}
function projection(row: Revision): OverlaySnapshot {
  return Object.freeze({ revision: row.entry.revision, panels: row.document.panels });
}
function invalidOverlay() {
  return new RpcFailure(
    "bad_request",
    "Invalid overlay request. Nothing changed. Inspect the workspace, then use its latest head and a version 1 layer with distinct commands, panels or removal IDs, or choose one revision to step back.",
  );
}
export class Palettes {
  readonly #history: Journal;
  readonly #git: OverlayGit;
  constructor(
    private readonly k: KernelContext,
    publish: (id: string, data: PaletteData, overlay: OverlaySnapshot) => void,
  ) {
    k.store.migrate("palette", ["CREATE TABLE workspace_palettes(workspace_id TEXT PRIMARY KEY, value TEXT NOT NULL)"]);
    this.#history = new Journal(k);
    this.#git = new OverlayGit(k, this.#history);
    k.workspaces.onRemoved(({ id }) => {
      k.store.db.query("DELETE FROM workspace_palettes WHERE workspace_id=?").run(id);
    });
    k.methods.define("palette.list", (raw, call) => {
      const params = decode.decodeOrUndefined(PaletteListRequest, raw);
      if (!params)
        throw new RpcFailure(
          "bad_request",
          "Cannot list this palette. Choose a workspace, an optional query up to 128 characters and an offset from 0 to 512.",
        );
      requireScope(k, call, params.workspaceId);
      return Object.freeze({
        ...(this.#read(params.workspaceId)?.current ?? initial),
        window: windowReportsOf(k).palette(params),
      });
    });
    k.methods.define("palette.edit", async (raw, call) => {
      const params = decode.decodeOrUndefined(PaletteEditRequest, raw);
      if (!params)
        throw new RpcFailure(
          "bad_request",
          "Invalid palette edit. Nothing changed. Supply the workspace, its latest revision as expected and one explicit put, remove, reset or undo. Check command IDs and shortcut modes.",
        );
      const { workspaceId, expected } = params;
      requireScope(k, call, workspaceId);
      const current = k.store.db
        .transaction(() => {
          const prior = this.#read(workspaceId);
          const old = prior?.current ?? initial;
          if (expected !== old.revision)
            throw new RpcFailure(
              "conflict",
              "The workspace palette changed. Nothing was overwritten. List the current palette before editing again.",
            );
          const actions = update(params, old.actions, prior?.previous);
          const head = this.#history.ensure(workspaceId, old);
          const next = Object.freeze({ revision: ulid(), actions, canUndo: true });
          this.#save(workspaceId, old, next);
          const revision = this.#history.palette(
            workspaceId,
            head,
            next,
            call.principal,
            paletteSummary(params.change),
          );
          return { next, revision };
        })
        .immediate();
      publish(workspaceId, current.next, projection(current.revision));
      await this.#git.publish(workspaceId, current.revision);
      return current.next;
    });
    k.methods.define("overlay.inspect", async (raw, call) => {
      const params = decode.decodeOrUndefined(OverlayQuery, raw);
      if (!params) throw invalidOverlay();
      const { workspaceId } = params;
      requireScope(k, call, workspaceId);
      const { head, info } = k.store.db
        .transaction(() => {
          const head = this.#history.ensure(workspaceId, this.#read(workspaceId)?.current ?? initial);
          return { head, info: this.#history.inspect(head, params) };
        })
        .immediate();
      const repository = await this.#git.publish(workspaceId, head);
      return Object.freeze({ ...info, repository });
    });
    k.methods.define("overlay.preview", (raw, call) => {
      const params = decode.decodeOrUndefined(OverlayProposal, raw);
      if (!params) throw invalidOverlay();
      const { workspaceId } = params;
      requireScope(k, call, workspaceId);
      return k.store.db
        .transaction(() => {
          const head = this.#history.ensure(workspaceId, this.#read(workspaceId)?.current ?? initial);
          return this.#history.preview(head, params);
        })
        .immediate();
    });
    k.methods.define("overlay.edit", async (raw, call) => {
      const proposal = decode.decodeOrUndefined(OverlayProposal, raw);
      if (!proposal) throw invalidOverlay();
      const { workspaceId } = proposal;
      requireScope(k, call, workspaceId);
      const { head, palette, info } = k.store.db
        .transaction(() => {
          const old = this.#read(workspaceId)?.current ?? initial;
          const prior = this.#history.ensure(workspaceId, old);
          const head = this.#history.commit(prior, proposal, call.principal);
          const palette =
            head.palette === old.revision
              ? old
              : Object.freeze({ revision: head.palette, actions: head.document.actions, canUndo: true });
          if (palette !== old) this.#save(workspaceId, old, palette);
          return { head, palette, info: this.#history.inspect(head, { workspaceId }) };
        })
        .immediate();
      publish(workspaceId, palette, projection(head));
      const repository = await this.#git.publish(workspaceId, head);
      return Object.freeze({ ...info, repository });
    });
  }
  #save(workspaceId: string, old: PaletteData, next: PaletteData) {
    this.k.store.db
      .query(
        "INSERT INTO workspace_palettes(workspace_id,value) VALUES (?,?) ON CONFLICT(workspace_id) DO UPDATE SET value=excluded.value",
      )
      .run(workspaceId, JSON.stringify({ current: next, previous: old.actions }));
  }
  overlay(id: string) {
    try {
      const current = this.#history.latest(id);
      return current && projection(current);
    } catch (error) {
      if (error instanceof RpcFailure) return undefined;
      throw error;
    }
  }
  /** A damaged preset must not take the workspace's chat and panels down with it. */
  view(id: string) {
    try {
      return this.#read(id)?.current;
    } catch (error) {
      if (error instanceof RpcFailure) return undefined;
      throw error;
    }
  }
  #read(id: string) {
    const row = this.k.store.db
      .query<{ value: string }, [string]>(
        "SELECT substr(value,1,70001) AS value FROM workspace_palettes WHERE workspace_id=?",
      )
      .get(id);
    if (!row) return;
    let parsed: unknown;
    try {
      if (row.value.length <= 70000) parsed = JSON.parse(row.value);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
    const result = decode.decodeOrUndefined(saved, parsed);
    if (result?.current.canUndo && result.current.revision !== "initial") return result;
    throw new RpcFailure(
      "conflict",
      "The saved workspace palette is unreadable. Custom shortcuts are inactive. No actions were overwritten. Restore the palette from a known good backup.",
      { reason: "invalid_palette" },
    );
  }
}
