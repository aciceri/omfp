/**
 * Commands (UI-095): every keyboard action and every `:` command line entry is a command id run through one registry.
 * The keymap maps key sequences to ids; the command line lists the registered commands with completion.
 *
 * Several widgets may register the same id in different **scopes**: View mode's `j` runs `nav.next`, which moves
 * between messages in the `transcript` scope and does what another widget registers in its own. A scope is the
 * `data-omfp-scope` attribute of a widget's root element; {@link CommandRegistry.resolve} prefers the command of the
 * innermost scope around the focused element, then the global one (no scope).
 */

import { type PaletteItem, PaletteItems } from "@omfp/protocol";

/** One runnable command. */
export interface Command {
  /** Dotted id, e.g. `thread.archive`; the keymap binds to it. */
  readonly id: string;
  /** Shown in the command line's completion list. */
  readonly title: string;
  /** A longer explanation for `:describe-command` (UI-265); the title stands alone without one. */
  readonly description?: string;
  /** The init file that registered it (UI-261), for `:describe-command`; `undefined` for widgets and the frame. */
  readonly init?: "user" | "workspace";
  /**
   * The workspace or user widget that registered it (its reference, UI-351): set by `useCommand` inside a module
   * widget; `undefined` for built-ins, the frame and init files.
   */
  readonly widget?: string;
  /** Names typed after `:` besides the id, e.g. `archive` for `thread.archive`. */
  readonly aliases?: readonly string[];
  /** Widget scope it belongs to; global when absent. */
  readonly scope?: string;
  /**
   * Completions of the argument being typed, given the arguments before it (`:theme ` → `light`, `dark`, `system`;
   * `:widget add ` → the widgets).
   */
  readonly args?: (before: readonly string[]) => readonly string[];
  /** Its arguments may be new words: Enter in the `:` line runs what is typed, never a completion of it (UI-2080). */
  readonly freeArgs?: boolean;
  /** Complete without its arguments: the command palette runs it at once instead of opening the `:` line (UI-2083). */
  readonly optionalArgs?: boolean;
  /**
   * Hidden from the command line and not run when `false`. `args` are those it would run with when known (a context
   * menu item passes its target, UI-315), so a command can offer itself for some targets only.
   */
  readonly enabled?: (args?: readonly string[]) => boolean;
  /**
   * Shows what running with `args` would do while the `:` line highlights that completion (UI-1002, the themes of
   * `:theme`); returns what undoes it, called when the highlight moves on or the line closes without running it.
   */
  readonly preview?: (args: readonly string[]) => (() => void) | undefined;
  /** `element` is the target a context menu item runs it on (UI-315), `undefined` from the `:` line and keys. */
  run(args: readonly string[], element?: Element): void | Promise<void>;
}

/** The HTML attribute naming a widget's command scope. */
export const SCOPE_ATTRIBUTE = "data-omfp-scope";

/** Scopes around `element`, innermost first. */
export function scopesAt(element: Element | null): string[] {
  const scopes: string[] = [];
  for (let node = element; node !== null; node = node.parentElement) {
    const scope = node.getAttribute(SCOPE_ATTRIBUTE);
    if (scope !== null) {
      scopes.push(scope);
    }
  }
  return scopes;
}

const presets = new WeakMap<Command, PaletteItem>();
export function presetOf(command: Command): PaletteItem | undefined {
  return presets.get(command);
}

export class CommandRegistry {
  /** Newest registration last; a later registration of the same id and scope shadows the earlier one. */
  #commands: Command[] = [];
  readonly #listeners = new Set<() => void>();
  #presets: readonly PaletteItem[] = [];
  #projection: readonly Command[] | undefined;
  #generation = 0;

  /** UI-1771. A preset is a literal invocation, never an alias or a command line.
   * Dispose only this installation, even when a newer workspace has already replaced it. */
  installPalette(items: readonly PaletteItem[]): () => void {
    const installed = PaletteItems(items);
    this.#presets = installed;
    this.#changed();
    return () => {
      if (this.#presets !== installed) return;
      this.#presets = [];
      this.#changed();
    };
  }

  /** Adds `command`; returns the function that removes it. */
  register(command: Command): () => void {
    this.#commands = [...this.#commands, command];
    this.#changed();
    return () => {
      this.#commands = this.#commands.filter((registered) => registered !== command);
      this.#changed();
    };
  }

  /** Registered commands, newest registration of each (id, scope) only. */
  list(): readonly Command[] {
    if (this.#projection) return this.#projection;
    const seen = new Set<string>();
    const commands: Command[] = [];
    for (const command of [...this.#commands].reverse()) {
      const key = `${command.scope ?? ""}\u0000${command.id}`;
      if (!seen.has(key)) {
        seen.add(key);
        commands.push(command);
      }
    }
    commands.reverse();
    if (this.#presets.length > 0) {
      const taken = new Set(commands.flatMap((c) => [c.id, ...(c.aliases ?? [])]));
      const byTarget = new Map<string, PaletteItem[]>();
      for (const preset of this.#presets)
        if (!taken.has(`quick.${preset.id}`)) {
          const group = byTarget.get(preset.command) ?? [];
          group.push(preset);
          byTarget.set(preset.command, group);
        }
      const extra: Command[] = [];
      for (const target of commands) {
        for (const action of byTarget.get(target.id) ?? []) extra.push(this.#preset(target, action));
      }
      for (const preset of extra) commands.push(preset);
    }
    this.#projection = Object.freeze(commands);
    return this.#projection;
  }

  #preset(target: Command, action: PaletteItem): Command {
    const saved = action.args ?? Object.freeze([]);
    const lifetime = this.#generation;
    const active = (args?: readonly string[]): boolean =>
      !args?.length && this.#generation === lifetime && (target.enabled?.(saved) ?? true);
    const preset = Object.freeze({
      id: `quick.${action.id}`,
      title: action.title,
      ...(target.scope !== undefined && { scope: target.scope }),
      enabled: active,
      run: (args: readonly string[], element?: Element) => {
        if (active(args)) return target.run(saved, element);
      },
    });
    presets.set(preset, action);
    return preset;
  }

  /**
   * The enabled command for `id` (or an alias) in the innermost of `scopes`, else the global one; `args`, when given,
   * are what it would run with (its `enabled` sees them).
   */
  resolve(name: string, scopes: readonly string[] = [], args?: readonly string[]): Command | undefined {
    const matching = this.list().filter(
      (command) =>
        (command.id === name || (command.aliases?.includes(name) ?? false)) && (command.enabled?.(args) ?? true),
    );
    for (const scope of scopes) {
      const scoped = matching.find((command) => command.scope === scope);
      if (scoped !== undefined) {
        return scoped;
      }
    }
    return matching.find((command) => command.scope === undefined);
  }

  /** Runs `name` in `scopes` (on a context menu's target `element`); `false` when no enabled command answers to it. */
  run(name: string, args: readonly string[] = [], scopes: readonly string[] = [], element?: Element): boolean {
    const command = this.resolve(name, scopes, args);
    if (command === undefined) {
      return false;
    }
    void command.run(args, element);
    return true;
  }

  /** Calls `listener` whenever the set of commands changes. */
  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  #changed(): void {
    ++this.#generation;
    this.#projection = undefined;
    for (const listener of [...this.#listeners]) {
      listener();
    }
  }
}
