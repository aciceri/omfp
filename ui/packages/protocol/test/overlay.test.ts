/** PRT-657. Wire values stay owned through client and protocol projection. */
import { expect, test } from "bun:test";
import { applyViews, OverlayDocument, OverlayProposal, OverlaySnapshot, type ViewsState } from "../src/index.ts";

const expected = "01H0000000000000000000000A";
const workspaceId = "a".repeat(26);
// spec: PRT-657
test("layers and topic snapshots own their nested rows, retain empty strings and reject unknown executable content", () => {
  const panel = { id: "score", title: "Score", rows: [{ label: "Today", value: "" }] };
  const proposal = OverlayProposal({
    workspaceId,
    expected,
    change: { kind: "apply", layer: { version: 1, panels: [panel] } },
  });
  if (proposal.change.kind !== "apply") throw new Error("Missing proposal");
  const document = OverlayDocument({ ...proposal.change.layer, actions: [] });
  const snapshot = OverlaySnapshot({ revision: expected, panels: [panel] });
  const state: ViewsState = { widgets: [], stored: {} };
  const next = applyViews(state, { kind: "views_keymap", keymap: [], overlay: snapshot });
  panel.rows.splice(0, 1);
  expect(next.overlay?.panels[0]?.rows).toEqual([{ label: "Today", value: "" }]);
  expect(applyViews(next, { kind: "views_keymap", keymap: [] }).overlay).toBe(snapshot);
  expect(state.overlay).toBeUndefined();
  expect(document.panels).toEqual(snapshot.panels);
  const layer = proposal.change.layer;
  expect(
    [
      proposal,
      proposal.change,
      layer,
      layer.panels,
      layer.panels?.[0],
      layer.panels?.[0]?.rows,
      layer.panels?.[0]?.rows[0],
      document,
      snapshot,
      snapshot.panels,
      snapshot.panels[0]?.rows[0],
    ].every(Object.isFrozen),
  ).toBe(true);
  expect(OverlayDocument({ version: 1, panels: [], actions: [] })).toEqual({ version: 1, panels: [], actions: [] });
  for (const value of [undefined, null, 2, "1"])
    expect(() => OverlayDocument({ ...document, version: value })).toThrow();
  expect(() => OverlaySnapshot({ ...snapshot, panels: [{ ...document.panels[0], html: "<script />" }] })).toThrow();
  expect(() =>
    OverlaySnapshot({
      ...snapshot,
      panels: Array.from({ length: 17 }, (_, index) => ({ ...document.panels[0], id: `p${index}` })),
    }),
  ).toThrow();
  expect(() => OverlaySnapshot({ ...snapshot, panels: [{ ...panel, rows: [] }] })).toThrow();
  expect(() =>
    OverlayProposal({ workspaceId, expected, change: { kind: "apply", layer: { version: 1, removePanels: null } } }),
  ).toThrow();
  expect(() => OverlayProposal({ workspaceId, expected, change: { kind: "revert", revision: "initial" } })).toThrow();
});
