/** PRT-655. The palette carries data, never callbacks or implicit resets. */
import { expect, test } from "bun:test";
import { applyViews, PaletteAction, PaletteChange, PaletteSnapshot, type ViewsState } from "../src/index.ts";

const base = {
  id: "night",
  title: "Night shift",
  command: "theme.set",
  args: ["dark"],
  pinned: true,
  keywords: ["evening"],
  shortcuts: [{ mode: "normal" as const, keys: "Space d" }],
};

// spec: PRT-655
test("palette changes own every field and allow empty lists and deliberate edits only", () => {
  const source = structuredClone(base);
  const action = PaletteAction(source);
  const snapshot = PaletteSnapshot({ revision: "initial", actions: [source], canUndo: false });
  const first = source.shortcuts[0];
  if (!first) throw new Error("Missing test shortcut");
  first.keys = "Space x";
  source.keywords[0] = "wrong";
  source.args.length = 0;
  expect(snapshot.actions[0]).toEqual(base);
  expect(action).toEqual(base);
  expect(
    [snapshot, snapshot.actions, action, action.args, action.keywords, action.shortcuts, action.shortcuts?.[0]].every(
      Object.isFrozen,
    ),
  ).toBe(true);
  expect(PaletteAction({ ...base, args: [], keywords: [], shortcuts: [] })).toEqual({
    ...base,
    args: [],
    keywords: [],
    shortcuts: [],
  });
  for (const value of [
    { kind: "put", action },
    { kind: "remove", id: "night" },
    { kind: "undo" },
    { kind: "reset" },
  ] as const)
    expect(PaletteChange(value)).toEqual(value);
  for (const bad of [
    {},
    { kind: "remove" },
    { kind: "reset", id: undefined },
    { kind: "reset", workspaceId: "x" },
    { kind: "add", action },
  ])
    expect(() => PaletteChange(bad)).toThrow();
  for (const edit of [
    { id: "two words" },
    { command: "quick.night" },
    { command: "" },
    { title: " " },
    { args: null },
    { args: ["x".repeat(513)] },
    { keywords: ["  "] },
    { title: "no\nline" },
    { command: "theme.set dark" },
    { code: "run()" },
  ])
    expect(() => PaletteAction({ ...base, ...edit })).toThrow();
});

// spec: PRT-655, UI-1987
test("only reachable keyboard chords, modes and sequences can be assigned", () => {
  for (const [mode, keys] of [
    ["normal", "Space d"],
    ["threads", "g t"],
    ["view", "j"],
    ["insert", "Meta-Shift-j"],
    ["insert", "Enter"],
    ["insert", "Shift-Enter"],
    ["insert", "Ctrl-Shift-Enter"],
    ["insert", "Alt-Enter"],
    ["insert", "Meta-Enter"],
    ["normal", "Ctrl-Shift-a"],
    ["insert", "F6"],
  ] as const) {
    expect(PaletteAction({ ...base, shortcuts: [{ mode, keys }] }).shortcuts?.[0]).toEqual({ mode, keys });
  }
  for (const [mode, keys] of [
    ["insert", "x"],
    ["insert", "Space x"],
    ["insert", "Alt-h"],
    ["insert", "Shift-Enter x"],
    ["cmdline", "Ctrl-n"],
    ["normal", "Esc"],
    ["normal", "Shift-Enter"],
    ["view", "Enter"],
    ["normal", ":"],
    ["normal", "Space  x"],
    ["normal", "Space Esc"],
    ["view", "Ctrl-c"],
    ["threads", "Ctrl-ATTACK"],
    ["normal", "Meta-K"],
    ["normal", "Meta-Shift-4"],
    ["threads", "Alt-Shift-k"],
    ["insert", "Ctrl-Shift-1"],
    ["normal", "x y z a b"],
    ["normal", ""],
  ]) {
    expect(() => PaletteAction({ ...base, shortcuts: [{ mode, keys }] })).toThrow();
  }
  const action = PaletteAction(base);
  const both = (keys: string, mode: string) => ({
    revision: "initial",
    actions: [action, { ...base, id: "other", shortcuts: [{ mode, keys }] }],
    canUndo: false,
  });
  expect(() => PaletteSnapshot(both("Space d", "normal"))).toThrow();
  expect(() => PaletteSnapshot(both("Space", "threads"))).toThrow();
  expect(() => PaletteSnapshot(both("Space d f", "view"))).toThrow();
  expect(() => PaletteSnapshot({ ...both("Space e", "threads"), actions: [action, action] })).toThrow();
  expect(PaletteSnapshot(both("Space e", "threads")).actions).toHaveLength(2);
});

// spec: PRT-655
test("palette overlays travel with the workspace keymap without losing older declarations", () => {
  const state: ViewsState = { manifest: null, init: null, stored: {}, widgets: [], methods: [], keymap: [] };
  const palette = PaletteSnapshot({ revision: "initial", actions: [base], canUndo: false });
  const event = { kind: "views_keymap", keymap: [{ mode: "normal", keys: "d", command: "down" }] } as const;
  const changed = applyViews(state, { ...event, keymap: [...event.keymap], palette });
  expect(changed.palette).toEqual(palette);
  expect(changed.keymap).toEqual([...event.keymap]);
  expect(applyViews(changed, { kind: "views_keymap", keymap: [] }).palette).toEqual(palette);
  expect(applyViews(state, { kind: "views_keymap", keymap: [] })).toEqual(state);
  expect(state.palette).toBeUndefined();
});
