/** UI-1771–1773. The actual command registry, live binding layers and agent-facing metadata. */
import { expect, test } from "bun:test";
import { type PaletteData, PaletteSnapshot } from "@omfp/protocol";
import { act, renderHook } from "@testing-library/react";
import { createKeyHandler } from "../../src/keymap/handler.ts";
import { type Binding, bindingsIn, keyToken } from "../../src/keymap/keymap.ts";
import { paletteBindings, paletteCatalog, usePalette } from "../../src/keymap/palette.ts";
import { CommandRegistry } from "../../src/sdk/commands.ts";

const item = {
  id: "focus",
  title: "Focus on project",
  command: "project.focus",
  args: ["one argument", "two"],
  shortcuts: [{ mode: "normal", keys: "Space z f" }],
} as const;
const data = PaletteSnapshot({ revision: "initial", canUndo: false, actions: [item] });
const base: readonly Binding[] = [
  { mode: "normal", keys: "Space k", command: "other.move" },
  { mode: "view", keys: "Space k", command: "view.keep" },
  { mode: "normal", keys: "g t", command: "first" },
  { mode: "normal", keys: "g g", command: "top" },
  { mode: "insert", keys: "Ctrl-k", command: "kill" },
];

// spec: UI-1771
test("only a live, enabled canonical target gets the preset's exact saved arguments and scope", () => {
  const commands = new CommandRegistry();
  const calls: (readonly string[])[] = [];
  let on = true;
  const target = {
    id: item.command,
    title: "Focus",
    scope: "details",
    enabled: (args?: readonly string[]) => on && args?.length === 2,
    run: (args: readonly string[]) => {
      calls.push(args);
    },
  };
  const dispose = commands.installPalette(data.actions);
  const name = "quick.focus";
  const run = () => commands.run(name, [], ["details"]);
  commands.register({ ...target, id: "look.alike", aliases: [item.command] });
  expect(run()).toBe(false);
  const remove = commands.register(target);
  const stale = commands.resolve(name, ["details"]);
  expect(stale?.title).toBe(item.title);
  expect(commands.run(name)).toBe(false);
  expect(commands.run(name, ["not saved"], ["details"])).toBe(false);
  expect(run()).toBe(true);
  expect(calls).toEqual([item.args]);
  on = false;
  expect(run()).toBe(false);
  on = true;
  remove();
  expect(run()).toBe(false);
  stale?.run([]);
  commands.register(target);
  const collide = commands.register({ ...target, id: "alias", aliases: [name], scope: "elsewhere" });
  expect(run()).toBe(false);
  collide();
  const former = commands.resolve(name, ["details"]);
  expect(former).toBeDefined();
  dispose();
  expect(run()).toBe(false);
  former?.run([]);
  expect(calls).toEqual([item.args]);
});

// spec: UI-1771, UI-1772
test("the frame follows workspace edits and target hot reload without stealing a chord or leaking an old action", () => {
  const commands = new CommandRegistry();
  const props: { palette: PaletteData | undefined; workspace: string } = { palette: data, workspace: "one" };
  const h = renderHook(({ workspace, palette }) => usePalette(commands, base, workspace, palette), {
    initialProps: props,
  });
  expect(h.result.current.bindings).toBe(base);
  const target = { id: item.command, title: "Focus project", run: () => {} };
  let remove: (() => void) | undefined;
  act(() => {
    remove = commands.register(target);
  });
  expect(h.result.current.bindings.at(-1)).toMatchObject({ command: "quick.focus", keys: "Space z f" });
  const previous = commands.resolve("quick.focus");
  h.rerender({ workspace: "one", palette: { ...data, actions: [{ ...item, title: "Renamed", shortcuts: [] }] } });
  expect(previous?.enabled?.()).toBe(false);
  expect(commands.resolve("quick.focus")?.title).toBe("Renamed");
  expect(h.result.current.bindings).toBe(base);
  h.rerender({ workspace: "two", palette: undefined });
  expect(commands.resolve("quick.focus")).toBeUndefined();
  h.rerender({ workspace: "two", palette: { ...data, actions: [{ ...item, command: "quick.loop" }] } });
  expect(commands.resolve("quick.focus")).toBeUndefined();
  expect(h.result.current.invalid).toBe(true);
  h.rerender(props);
  act(() => {
    remove?.();
  });
  expect(h.result.current.bindings).toBe(base);
  h.unmount();
  commands.register(target);
  expect(commands.resolve("quick.focus")).toBeUndefined();
});

// spec: UI-1772
test("a replacement matches one effective key owner without hiding a different command, prefix or text binding", () => {
  const bind = (keys: string, mode: "normal" | "threads" | "insert" = "normal", replaces?: string) =>
    paletteBindings(base, [{ ...item, shortcuts: [{ keys, mode, ...(replaces && { replaces }) }] }]);
  for (const plan of [
    bind("g"),
    bind("g t x"),
    bind("g t"),
    bind("g t", "normal", "wrong"),
    bind("Space k", "normal", "other.move"),
    bind("Ctrl-k", "insert"),
    bind("x", "normal", "absent"),
  ]) {
    expect(plan.bindings).toBe(base);
    expect(plan.blocked).toHaveLength(1);
  }
  const plan = bind("Space k", "threads", "other.move");
  expect(plan.blocked).toEqual([]);
  const active = (mode: "threads" | "view") =>
    bindingsIn(plan.bindings, mode).find((x) => x.keys === "Space k")?.command;
  expect(active("threads")).toBe("quick.focus");
  expect(active("view")).toBe("view.keep");
  expect(bind("g t", "normal", "first").bindings.find((b) => b.keys === "g t")?.command).toBe("quick.focus");
  expect(keyToken({ key: "P", code: "KeyP", shiftKey: true, metaKey: true, altKey: false, ctrlKey: false })).toBe(
    "Meta-Shift-p",
  );
});

// spec: UI-1771, UI-1772
test("an older key listener cannot dispatch a new widget posing as the old preset", () => {
  const commands = new CommandRegistry();
  let count = 0;
  const target = {
    id: item.command,
    title: item.title,
    run: () => {
      count++;
    },
  };
  commands.register(target);
  const dispose = commands.installPalette(data.actions);
  const handle = createKeyHandler({ commands, bindings: paletteBindings(base, data.actions).bindings, now: () => 0 });
  const hit = () => {
    for (const key of [" ", "z", "f"]) handle(new KeyboardEvent("keydown", { key }));
  };
  hit();
  expect(count).toBe(1);
  dispose();
  commands.register({ ...target, id: "quick.focus" });
  hit();
  expect(count).toBe(1);
  const overlapping = [...base, { mode: "normal" as const, command: "longer", keys: "g t x" }];
  const plan = paletteBindings(overlapping, [
    { ...item, shortcuts: [{ mode: "normal", keys: "g t", replaces: "first" }] },
  ]);
  expect(plan.bindings).toBe(overlapping);
});

// spec: UI-1773
test("catalog shows effective key ownership but never forwards private arguments or code", () => {
  const command = { id: "other.move", title: "Move", aliases: ["mv"], run: () => {}, description: "not exported" };
  const snapshot = paletteCatalog(
    [command, { ...command, id: "view.keep" }, { ...command, id: "invalid id" }],
    base.map((k) => ({ ...k, args: ["not exported"] })),
  );
  expect(snapshot).toEqual([
    { id: "other.move", title: "Move", aliases: ["mv"], keys: [{ mode: "threads", keys: "Space k" }] },
    { id: "view.keep", title: "Move", aliases: ["mv"], keys: [{ mode: "view", keys: "Space k" }] },
  ]);
  expect(Object.isFrozen(snapshot[0]?.keys)).toBe(true);
  expect(
    paletteCatalog(
      Array.from({ length: 530 }, (_, i) => ({ ...command, id: "test.a" + i })),
      [],
    ),
  ).toHaveLength(512);
});

// spec: UI-1987, UI-1772
test("palette shortcuts can replace Shift-Enter on composer.queue and bind Ctrl-Shift-Enter", () => {
  const composerBase: readonly Binding[] = [
    { mode: "insert", keys: "Enter", command: "composer.send" },
    { mode: "insert", keys: "Shift-Enter", command: "composer.queue" },
    { mode: "insert", keys: "Alt-Enter", command: "composer.newline" },
  ];
  const actions = [
    {
      id: "newline",
      title: "Insert newline",
      command: "composer.newline",
      shortcuts: [{ mode: "insert" as const, keys: "Shift-Enter", replaces: "composer.queue" }],
    },
    {
      id: "queue",
      title: "Queue follow-up",
      command: "composer.queue",
      shortcuts: [{ mode: "insert" as const, keys: "Ctrl-Shift-Enter" }],
    },
  ];
  const plan = paletteBindings(composerBase, actions);
  expect(plan.blocked).toEqual([]);
  expect(plan.bindings.find((b) => b.mode === "insert" && b.keys === "Shift-Enter")?.command).toBe("quick.newline");
  expect(plan.bindings.find((b) => b.mode === "insert" && b.keys === "Ctrl-Shift-Enter")?.command).toBe("quick.queue");
});
