/** DMN-1820. One change set per revision. Only after the entire result fits can the journal publish it.
 * The decoder owns the field ordering, so equality of these JSON trees is structural. Position is a presentation
 * detail. Restoring a deleted item puts it back among its former neighbours, without reordering later additions.
 */
import { decode } from "@omfp/core";
import {
  type OverlayDelta,
  OverlayDocument,
  type OverlayPanel,
  type OverlayProposal,
  type PaletteItem,
} from "@omfp/protocol";
import { RpcFailure } from "../../rpc.ts";

export function differences(before: OverlayDocument, after: OverlayDocument): readonly OverlayDelta[] {
  const changes: OverlayDelta[] = [];
  function visit<T extends { readonly id: string }>(
    old: readonly T[],
    current: readonly T[],
    add: (change: { readonly id: string; readonly before?: T; readonly after?: T }) => void,
  ) {
    const prior = new Map(old.map((item) => [item.id, item]));
    const next = new Map(current.map((item) => [item.id, item]));
    for (const [id, entry] of prior) {
      const result = next.get(id);
      if (!result) add({ id, before: entry });
      else if (!Bun.deepEquals(entry, result)) add({ id, before: entry, after: result });
    }
    for (const [id, entry] of next) if (!prior.has(id)) add({ id, after: entry });
  }
  visit<PaletteItem>(before.actions, after.actions, (entry) =>
    changes.push(Object.freeze({ kind: "action", ...entry })),
  );
  visit<OverlayPanel>(before.panels, after.panels, (entry) => changes.push(Object.freeze({ kind: "panel", ...entry })));
  return Object.freeze(changes);
}

type Change = OverlayProposal["change"];
function merge<T extends { readonly id: string }>(
  what: "panel" | "action",
  old: readonly T[],
  puts: readonly T[] = [],
  removes: readonly string[] = [],
) {
  const items = new Map(old.map((item) => [item.id, item]));
  for (const id of removes)
    if (!items.delete(id))
      throw new RpcFailure(
        "not_found",
        `Unknown ${what} to remove. Nothing changed. Inspect the current workspace and choose a saved ID.`,
      );
  for (const item of puts) items.set(item.id, item);
  return [...items.values()];
}

function checked(actions: readonly PaletteItem[], panels: readonly OverlayPanel[]) {
  const result = decode.decodeOrUndefined(OverlayDocument, { version: 1, actions, panels });
  if (!result)
    throw new RpcFailure(
      "conflict",
      "The combined overlay has conflicting shortcuts or exceeds 64 commands, 16 panels or 32,768 JSON code units per collection. Nothing changed. Inspect existing items and preview a smaller edit with distinct keys.",
    );
  return result;
}

export function applyLayer(before: OverlayDocument, { layer }: Extract<Change, { kind: "apply" }>) {
  return checked(
    merge("action", before.actions, layer.actions, layer.removeActions),
    merge("panel", before.panels, layer.panels, layer.removePanels),
  );
}

/** The journal must first rule out every intervening touch of the keys, including delete and re-create. */
export function inverse(current: OverlayDocument, prior: OverlayDocument, changes: readonly OverlayDelta[]) {
  function undo<T extends { readonly id: string }>(
    items: readonly T[],
    old: readonly T[],
    touched: ReadonlySet<string>,
  ) {
    // Walk former positions once. Keep restored groups adjacent to their closest surviving predecessor.
    const live = new Map(items.map((item) => [item.id, item]));
    const previous = new Map(old.map((item) => [item.id, item]));
    const groups = new Map<string, T[]>();
    let anchor = "";
    for (const item of old) {
      if (live.has(item.id)) anchor = item.id;
      else if (touched.has(item.id)) {
        const group = groups.get(anchor) ?? [];
        group.push(item);
        groups.set(anchor, group);
      }
    }
    const result = [...(groups.get("") ?? [])];
    for (const item of items) {
      const value = touched.has(item.id) ? previous.get(item.id) : item;
      if (value) result.push(value);
      result.push(...(groups.get(item.id) ?? []));
    }
    return result;
  }
  const keys = (kind: OverlayDelta["kind"]) =>
    new Set(changes.filter((item) => item.kind === kind).map((item) => item.id));
  return checked(
    undo(current.actions, prior.actions, keys("action")),
    undo(current.panels, prior.panels, keys("panel")),
  );
}
