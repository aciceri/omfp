/** DMN-1809, DMN-1810. The stored layer contains only one workspace's presets and one undo point.
 * A connected window can report a different set of commands at any time. Its report is for discovery only.
 */
import { decode } from "@omfp/core";
import {
  type PaletteData,
  type PaletteEditParams,
  PaletteEditRequest,
  type PaletteItem,
  PaletteItems,
  PaletteListRequest,
  PaletteSnapshot,
} from "@omfp/protocol";
import type { CallContext, KernelContext } from "../../kernel/context.ts";
import { ulid } from "../../kernel/ids.ts";
import { RpcFailure } from "../../rpc.ts";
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
      "Palette tools only reach the caller's workspace. Nothing changed. Choose that workspace.",
    );
  k.workspaces.require(workspaceId);
}
export class Palettes {
  constructor(
    private readonly k: KernelContext,
    publish: (id: string, data: PaletteData) => void,
  ) {
    k.store.migrate("palette", ["CREATE TABLE workspace_palettes(workspace_id TEXT PRIMARY KEY, value TEXT NOT NULL)"]);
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
    k.methods.define("palette.edit", (raw, call) => {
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
          const next = Object.freeze({ revision: ulid(), actions, canUndo: true });
          const value = JSON.stringify({ current: next, previous: old.actions });
          k.store.db
            .query(
              "INSERT INTO workspace_palettes(workspace_id,value) VALUES (?,?) ON CONFLICT(workspace_id) DO UPDATE SET value=excluded.value",
            )
            .run(workspaceId, value);
          return next;
        })
        .immediate();
      publish(workspaceId, current);
      return current;
    });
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
