/** UI-1771..1773. The last, reversible keymap layer and its public projection for palette_list. */
import { decode } from "@omfp/core";
import {
  overlappingKeys,
  type PaletteCommand,
  PaletteCommands,
  type PaletteData,
  type PaletteItem,
  type PaletteShortcut,
  PaletteSnapshot,
} from "@omfp/protocol";
import { useCallback, useLayoutEffect, useMemo, useSyncExternalStore } from "react";
import { type Command, type CommandRegistry, presetOf } from "../sdk/commands.ts";
import { type Binding, bindingsIn, mergeBindings, type WindowMode } from "./keymap.ts";

interface BlockedKey {
  readonly action: PaletteItem;
  readonly shortcut: PaletteShortcut;
  readonly conflict?: Binding;
}

export function paletteBindings(base: readonly Binding[], active: readonly PaletteItem[]) {
  const blocked: BlockedKey[] = [];
  const overlay: Binding[] = [];
  if (active.length) {
    const layers = {
      threads: bindingsIn(base, "threads"),
      view: bindingsIn(base, "view"),
      insert: bindingsIn(base, "insert"),
    };
    for (const action of active)
      for (const shortcut of action.shortcuts ?? []) {
        const { mode, keys, replaces } = shortcut;
        const modes: readonly Exclude<WindowMode, "cmdline">[] = mode === "normal" ? ["threads", "view"] : [mode];
        let miss = false;
        let conflict: Binding | undefined;
        for (const m of modes) {
          const owners = layers[m].filter((b) => overlappingKeys(b, shortcut));
          const owner = owners[0];
          if (
            owners.length > 1 ||
            (owner ? owner.keys !== keys || owner.command !== replaces : replaces !== undefined)
          ) {
            miss = true;
            conflict = owners.find((b) => b.keys !== keys) ?? owner;
            break;
          }
        }
        if (miss) blocked.push(Object.freeze({ action, shortcut, ...(conflict && { conflict }) }));
        else overlay.push({ mode, keys, command: `quick.${action.id}` });
      }
  }
  return Object.freeze({
    bindings: overlay.length ? Object.freeze(mergeBindings(base, overlay, "palette")) : base,
    blocked: Object.freeze(blocked),
  });
}

/** Only current, unambiguous presets may bind a chord. Subscribe while any are requested. */
export function usePalette(
  registry: CommandRegistry,
  base: readonly Binding[],
  workspace: string | undefined,
  raw: PaletteData | undefined,
) {
  const palette = useMemo(
    () => (workspace === undefined || raw === undefined ? undefined : decode.decodeOrUndefined(PaletteSnapshot, raw)),
    [workspace, raw],
  );
  const actions = palette?.actions;
  useLayoutEffect(() => (actions?.length ? registry.installPalette(actions) : undefined), [registry, actions]);
  const subscribe = useCallback(
    (f: () => void) => (actions?.length ? registry.subscribe(f) : () => {}),
    [registry, actions],
  );
  // IDs never contain spaces. A registration outside the preset set must not cancel an in-flight key sequence.
  const names = useSyncExternalStore(subscribe, () =>
    actions?.length
      ? registry
          .list()
          .map(presetOf)
          .flatMap((a) => (a ? [a.id] : []))
          .join(" ")
      : "",
  );
  const ids = useMemo(() => new Set(names.split(" ")), [names]);
  const active = useMemo(() => actions?.filter((a) => ids.has(a.id)) ?? [], [actions, ids]);
  const plan = useMemo(() => paletteBindings(base, active), [base, active]);
  return { ...plan, palette, invalid: raw !== undefined && palette === undefined };
}

/** Emit keys after mode precedence. Do not copy binding.args, titles of threads, descriptions or code.
 * The window supports extension commands. One non-portable ID must not take down discovery. */
export function paletteCatalog(commands: readonly Command[], bindings: readonly Binding[]): readonly PaletteCommand[] {
  const taken = { view: new Set<string>(), threads: new Set<string>() };
  for (const b of bindings) if (b.mode === "view" || b.mode === "threads") taken[b.mode].add(b.keys);
  const keys = new Map<string, { mode: Binding["mode"]; keys: string }[]>();
  for (const binding of bindings) {
    let { mode } = binding;
    if (mode === "normal") {
      const view = taken.view.has(binding.keys),
        threads = taken.threads.has(binding.keys);
      if (threads && view) continue;
      if (threads) mode = "view";
      if (view) mode = "threads";
    }
    const group = keys.get(binding.command) ?? [];
    if (group.length < 24) group.push({ mode, keys: binding.keys });
    keys.set(binding.command, group);
  }
  const byId = new Map<string, PaletteCommand>();
  for (const { id, title, aliases } of commands) {
    if (byId.has(id)) continue;
    const candidate = { id, title, aliases: aliases ?? [], keys: keys.get(id) ?? [] };
    const c = decode.decodeOrUndefined(PaletteCommands, [candidate])?.[0];
    if (c) byId.set(id, c);
    if (byId.size === 512) break;
  }
  return Object.freeze([...byId.values()]);
}
