/** PRT-657. Data only. Both inputs and persisted documents are owned, bounded snapshots.
 * Git's overlay.json can be used as an additive layer. Omitting an item never deletes it.
 */
import { decode } from "@omfp/core";
import {
  presetId as id,
  PaletteAction,
  PaletteItems,
  presetRevision,
  presetText as text,
  presetWorkspace as workspaceId,
} from "./palette.ts";

const { bounded, exact, struct, oneOf, optional, where, int, tagged, str } = decode;
const version: decode.Decoder<1> = (value) => (value === 1 ? 1 : decode.fail());
export const OverlayId = where(presetRevision, (s) => s !== "initial");
const row = exact(
  struct({
    label: text(80),
    value: text(512, true),
    tone: optional(oneOf(["neutral", "good", "warn", "bad"])),
  }),
);
export const OverlayPanel = exact(
  struct({
    id,
    title: text(96),
    subtitle: optional(text(240)),
    rows: bounded(row, 32, 1),
  }),
);
export type OverlayPanel = decode.Of<typeof OverlayPanel>;
const panels = where(
  bounded(OverlayPanel, 16),
  (items) => new Set(items.map((item) => item.id)).size === items.length && JSON.stringify(items).length <= 32768,
);
export const OverlaySnapshot = exact(struct({ revision: OverlayId, panels }));
export type OverlaySnapshot = decode.Of<typeof OverlaySnapshot>;
export const OverlayDocument = exact(struct({ version, actions: PaletteItems, panels }));
export type OverlayDocument = decode.Of<typeof OverlayDocument>;
const targets = (items: readonly { readonly id: string }[] = [], removed: readonly string[] = []) => {
  const names = [...items.map((item) => item.id), ...removed];
  return names.length === new Set(names).size;
};
const layer = where(
  exact(
    struct({
      version,
      actions: optional(PaletteItems),
      panels: optional(panels),
      removeActions: optional(bounded(id, 64)),
      removePanels: optional(bounded(id, 16)),
    }),
  ),
  (l) =>
    !!(l.actions?.length || l.panels?.length || l.removeActions?.length || l.removePanels?.length) &&
    targets(l.actions, l.removeActions) &&
    targets(l.panels, l.removePanels),
);
export const OverlayQuery = exact(struct({ workspaceId, revision: optional(OverlayId), before: optional(OverlayId) }));
export type OverlayQuery = decode.Of<typeof OverlayQuery>;
export const OverlayProposal = exact(
  struct({
    workspaceId,
    expected: OverlayId,
    summary: optional(text(160)),
    change: tagged("kind", {
      apply: exact(struct({ kind: oneOf(["apply"]), layer })),
      revert: exact(struct({ kind: oneOf(["revert"]), revision: OverlayId })),
    }),
  }),
);
export type OverlayProposal = decode.Of<typeof OverlayProposal>;

const actor = tagged("kind", {
  agent: exact(struct({ kind: oneOf(["agent"]), threadId: where(str, (s) => /^[0-9A-HJKMNP-TV-Z]{26}$/.test(s)) })),
  workspace: exact(struct({ kind: oneOf(["workspace"]) })),
  user: exact(struct({ kind: oneOf(["user"]) })),
  window: exact(struct({ kind: oneOf(["window"]) })),
  legacy: exact(struct({ kind: oneOf(["legacy"]) })),
  seed: exact(struct({ kind: oneOf(["seed"]) })),
});
const parent: decode.Decoder<string | null> = (v) => (v === null ? null : OverlayId(v));
export const OverlayEntry = where(
  exact(
    struct({
      revision: OverlayId,
      parent,
      time: where(int, (n) => n >= 0 && n <= 8640000000000000),
      summary: text(160),
      actor,
      reverts: optional(OverlayId),
    }),
  ),
  (e) =>
    (e.parent === null) === (e.actor.kind === "seed") && e.parent !== e.revision && (e.parent !== null || !e.reverts),
);
export type OverlayEntry = decode.Of<typeof OverlayEntry>;

function delta<const K extends "action" | "panel", T extends { readonly id: string }>(
  kind: K,
  item: decode.Decoder<T>,
) {
  return where(
    exact(struct({ kind: oneOf([kind]), id, before: optional(item), after: optional(item) })),
    (d) => !!(d.before || d.after) && (!d.before || d.before.id === d.id) && (!d.after || d.after.id === d.id),
  );
}
const change = tagged("kind", { action: delta("action", PaletteAction), panel: delta("panel", OverlayPanel) });
export type OverlayDelta = decode.Of<typeof change>;
const preview = { head: OverlayId, document: OverlayDocument, changes: bounded(change, 160) };
export const OverlayPreview = exact(struct(preview));
export type OverlayPreview = decode.Of<typeof OverlayPreview>;
const path = where(str, (s) => /^overlays\/[0-9a-f]{26}\/[0-7][0-9A-HJKMNP-TV-Z]{25}\.git$/.test(s));
export const OverlayRepository = tagged("kind", {
  synced: exact(struct({ kind: oneOf(["synced"]), path, commit: where(str, (s) => /^[0-9a-f]{40}$/.test(s)) })),
  pending: exact(struct({ kind: oneOf(["pending"]), path, reason: oneOf(["diverged", "unavailable", "busy"]) })),
});
export type OverlayRepository = decode.Of<typeof OverlayRepository>;
export const OverlayInspection = exact(
  struct({
    ...preview,
    selected: OverlayEntry,
    history: bounded(OverlayEntry, 10),
    before: optional(OverlayId),
    repository: OverlayRepository,
  }),
);
export type OverlayInspection = decode.Of<typeof OverlayInspection>;
