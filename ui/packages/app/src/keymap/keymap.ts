/**
 * The keymap (UI-095): data, not code. A binding maps a key sequence in a mode to a command id, which runs through the
 * command registry (`sdk/commands.ts`), so bindings can be made configurable later without touching any widget.
 *
 * Keys are written as tokens: a printable key is its character (`j`, `G`, `:`, `/`, `]`), other keys their name
 * (`Space`, `Esc`, `Enter`, `Tab`, `PageDown`, …), prefixed by modifiers in the order `Ctrl-`, `Alt-`, `Meta-` (and
 * `Shift-` only for non-printable keys: the character already says it for printable ones). A sequence is tokens
 * separated by spaces: `g g`, `Space n`.
 */

/**
 * The window's mode (UI-098): `threads` with nothing focused or the focus in the left column, `view` with the focus in
 * the view outside a text field, `insert` while a text field has the focus, `cmdline` while the `:` line is open.
 */
export type WindowMode = "threads" | "view" | "insert" | "cmdline";

/**
 * The mode a binding belongs to: a window mode, or `normal`, the layer `threads` and `view` share. A binding of
 * `threads` or `view` wins over a `normal` one with the same keys (UI-095).
 */
export type Mode = "normal" | WindowMode;

/** Whether `mode` is Threads or View mode, the two that share the `normal` layer. */
export function sharesNormal(mode: Mode): mode is "threads" | "view" {
  return mode === "threads" || mode === "view";
}

/**
 * The bindings in force in `mode`: its own, then (in `threads` and `view`) the `normal` ones whose keys it does not
 * bind itself.
 */
export function bindingsIn(bindings: readonly Binding[], mode: WindowMode): Binding[] {
  const own = bindings.filter((binding) => binding.mode === mode);
  if (!sharesNormal(mode)) {
    return own;
  }
  const bound = new Set(own.map((binding) => binding.keys));
  return [...own, ...bindings.filter((binding) => binding.mode === "normal" && !bound.has(binding.keys))];
}

/**
 * Where a binding comes from when it is not a default: the daemon's `[keymap]` entries (`config`, UI-097), the current
 * workspace's `ctx.keys.bind` (`workspace`, UI-210), or an init file's `bind` (`init:user`, `init:workspace`,
 * UI-262).
 */
export type BindingSource = "config" | "workspace" | "init:user" | "init:workspace" | "palette";

export interface Binding {
  readonly mode: Mode;
  /** Tokens separated by spaces, e.g. `g g`. */
  readonly keys: string;
  readonly command: string;
  /** Arguments passed to the command. */
  readonly args?: readonly string[];
  /** Where the binding comes from; a default without one. */
  readonly source?: BindingSource;
}

/**
 * The core's keys (UI-095): the `:` command line, `?` help, `i` into the composer, `Esc` out of it or out of the view,
 * `Ctrl-c` to clear the draft then abort (UI-063) or to interrupt the selected thread unless text is selected (UI-368).
 * Everything else (vim-style moves, the `Space` leader, the composer's readline keys) is a flavor's (`@omfp/flavor`
 * binds them from the user's init file, `Settings.keymap`); the threads picker stays at `:threads`.
 */
export const CORE_BINDINGS: readonly Binding[] = [
  // Ctrl-k belongs to line editing while typing, even before a flavor has loaded.
  { mode: "normal", keys: "Ctrl-k", command: "palette.open" },
  ...(["normal", "insert"] as const).flatMap((mode) =>
    ["Meta-k", "Meta-Shift-p", "Ctrl-Shift-p"].map((keys) => ({ mode, keys, command: "palette.open" })),
  ),
  { mode: "normal", keys: ":", command: "cmdline.open" },
  { mode: "normal", keys: "?", command: "help.open" },
  { mode: "normal", keys: "i", command: "composer.focus" },
  { mode: "view", keys: "Esc", command: "view.leave" },
  { mode: "insert", keys: "Esc", command: "focus.leave" },
  { mode: "insert", keys: "Ctrl-c", command: "composer.interrupt" },
  { mode: "insert", keys: "Enter", command: "composer.send" },
  { mode: "insert", keys: "Ctrl-Enter", command: "composer.queue" },
  { mode: "insert", keys: "Meta-Enter", command: "composer.queue" },
  { mode: "insert", keys: "Shift-Enter", command: "composer.queue" },
  { mode: "insert", keys: "Ctrl-q", command: "composer.queue" },
  { mode: "insert", keys: "Alt-Enter", command: "composer.newline" },
  { mode: "normal", keys: "Ctrl-c", command: "thread.abort" },
];

/** How long a started sequence waits for its next key. */
export const SEQUENCE_TIMEOUT_MS = 1000;

/** The parts of a `KeyboardEvent` a token is made of. */
export type KeyInput = Pick<KeyboardEvent, "key" | "code" | "ctrlKey" | "altKey" | "metaKey" | "shiftKey">;

const NAMED: Readonly<Record<string, string>> = { " ": "Space", Escape: "Esc", Esc: "Esc" };
/** Printable ASCII: what Alt leaves of a key outside macOS. */
const ASCII = /^[\x20-\x7e]+$/;
/** The letter or digit of a physical key (`KeyA`, `Digit1`). */
const LETTER_CODE = /^(?:Key([A-Z])|Digit([0-9]))$/;

/**
 * The key of an Alt chord: macOS's Option composes (`Option-a` is `å`, `Option-n` the dead key of `˜`), so a chord whose
 * key is not ASCII takes the letter or digit of its physical key (UI-021); elsewhere Alt leaves the key as typed.
 */
function altChordKey(event: KeyInput): string {
  if (event.key !== "Dead" && ASCII.test(event.key)) {
    return event.key;
  }
  const letter = LETTER_CODE.exec(event.code);
  return letter === null ? event.key : (letter[1] ?? letter[2] ?? event.key);
}

/**
 * Whether a key press is macOS's Option composing text (`å`, the dead key of `ñ`, `õ`): an Alt press without Ctrl or
 * Meta whose key is not ASCII. While typing it types its text instead of running a chord (UI-405).
 */
export function composesText(event: KeyInput): boolean {
  return event.altKey && !event.ctrlKey && !event.metaKey && (event.key === "Dead" || !ASCII.test(event.key));
}

/** The token of a key press; `undefined` for a lone modifier. */
export function keyToken(event: KeyInput): string | undefined {
  const key = event.altKey ? altChordKey(event) : event.key;
  if (key === "Control" || key === "Alt" || key === "Meta" || key === "Shift" || key === "Dead" || key === "") {
    return undefined;
  }
  const name = NAMED[key] ?? key;
  const printable = [...name].length === 1;
  const prefix = `${event.ctrlKey ? "Ctrl-" : ""}${event.altKey ? "Alt-" : ""}${event.metaKey ? "Meta-" : ""}`;
  // Ctrl/Alt chords on letters are written in lower case (`Ctrl-d`), whatever Caps Lock did to the key; Shift counts
  // on Ctrl and Meta chords (UI-760, UI-1772), so macOS's Option-Shift letters stay the Alt chord (UI-021).
  const base = printable && prefix !== "" ? name.toLowerCase() : name;
  const shifted = event.shiftKey && (!printable || ((event.ctrlKey || event.metaKey) && base !== base.toUpperCase()));
  return `${prefix}${shifted ? "Shift-" : ""}${base}`;
}

/** What one key press did. */
export type Match =
  /** A binding's sequence is complete. */
  | { readonly kind: "command"; readonly binding: Binding }
  /** The keys so far start at least one binding: wait for the next. */
  | { readonly kind: "pending"; readonly keys: string }
  /** No binding: the key is left to the page. */
  | { readonly kind: "none" };

/**
 * Matches key presses against bindings, one sequence at a time, in the window's mode ({@link bindingsIn}). A sequence
 * whose next key does not arrive within `timeoutMs` (by the injected clock) is dropped, unless it is held
 * ({@link KeymapMatcher.hold}). A complete binding wins over longer ones sharing its prefix, so defaults never bind
 * both `g` and `g g`.
 */
export class KeymapMatcher {
  readonly #bindings: readonly Binding[];
  readonly #inMode = new Map<WindowMode, readonly Binding[]>();
  readonly #now: () => number;
  readonly #timeoutMs: number;
  #pending: { keys: string[]; mode: WindowMode; at: number; held: boolean } | undefined;

  constructor(bindings: readonly Binding[], now: () => number, timeoutMs = SEQUENCE_TIMEOUT_MS) {
    this.#bindings = bindings;
    this.#now = now;
    this.#timeoutMs = timeoutMs;
  }

  /** The sequence typed so far (for a hint), if any. */
  get pending(): string | undefined {
    return this.#live()?.keys.join(" ");
  }

  feed(token: string, mode: WindowMode): Match {
    const pending = this.#live();
    const continued = pending !== undefined && pending.mode === mode ? [...pending.keys, token] : undefined;
    const match = continued === undefined ? undefined : this.#match(continued, mode);
    if (match !== undefined) {
      return match;
    }
    // The key does not continue the sequence: it may start a new one.
    return this.#match([token], mode) ?? this.#none();
  }

  reset(): void {
    this.#pending = undefined;
  }

  /** Keeps the sequence typed so far from timing out until it ends: the which-key panel shows it (UI-321). */
  hold(): void {
    if (this.#pending !== undefined) {
      this.#pending = { ...this.#pending, held: true };
    }
  }

  #match(keys: string[], mode: WindowMode): Match | undefined {
    const sequence = keys.join(" ");
    let candidates = this.#inMode.get(mode);
    if (candidates === undefined) {
      candidates = bindingsIn(this.#bindings, mode);
      this.#inMode.set(mode, candidates);
    }
    const exact = candidates.find((binding) => binding.keys === sequence);
    if (exact !== undefined) {
      this.#pending = undefined;
      return { kind: "command", binding: exact };
    }
    if (candidates.some((binding) => binding.keys.startsWith(`${sequence} `))) {
      this.#pending = { keys, mode, at: this.#now(), held: false };
      return { kind: "pending", keys: sequence };
    }
    return undefined;
  }

  #none(): Match {
    this.#pending = undefined;
    return { kind: "none" };
  }

  #live(): { keys: string[]; mode: WindowMode } | undefined {
    const pending = this.#pending;
    if (pending !== undefined && !pending.held && this.#now() - pending.at > this.#timeoutMs) {
      this.#pending = undefined;
      return undefined;
    }
    return pending;
  }
}

/** The keys bound to `command` in `mode`, for hints (`Space n`). */
export function keysFor(bindings: readonly Binding[], command: string, mode: Mode = "normal"): string[] {
  return bindings
    .filter((binding) => binding.command === command && binding.mode === mode)
    .map((binding) => binding.keys);
}

const MODIFIER = /^(Ctrl|Alt|Meta|Shift)-(?=.)/;
/** Named keys whose chip is a shorter word than their lowercased name (`ArrowUp` → `up`). */
const CHIP_NAMES: Readonly<Record<string, string>> = {
  Space: "spc",
  Escape: "esc",
  ArrowUp: "up",
  ArrowDown: "down",
  ArrowLeft: "left",
  ArrowRight: "right",
};

/** Whether the page runs on macOS (`navigator.platform` `MacIntel`, also in the desktop window's WKWebView). */
export const MAC = typeof navigator !== "undefined" && navigator.platform.startsWith("Mac");

/**
 * The key chip label of a key sequence (UI-148): lowercase words (`spc`, `esc`, `enter`, `alt+enter`, `ctrl+c`),
 * printable keys as typed (`G`, `:`), tokens separated by a space (`spc n`, `d d`); never symbol glyphs. On macOS
 * (`mac`) Alt is Option and Meta is Command (`opt+a`, `cmd+k`, UI-280, UI-1776).
 */
export function keyLabel(keys: string, mac = MAC): string {
  return normalizeKeys(keys)
    .split(" ")
    .map((token) => {
      const modifiers: string[] = [];
      let rest = token;
      for (let match = MODIFIER.exec(rest); match !== null; match = MODIFIER.exec(rest)) {
        const modifier = (match[1] ?? "").toLowerCase();
        modifiers.push(mac && modifier === "alt" ? "opt" : mac && modifier === "meta" ? "cmd" : modifier);
        rest = rest.slice(match[0].length);
      }
      const base = CHIP_NAMES[rest] ?? ([...rest].length === 1 ? rest : rest.toLowerCase());
      return [...modifiers, base].join("+");
    })
    .join(" ");
}

/** One `[keymap]` entry of the daemon's settings (UI-097), or of a workspace's `ctx.keys.bind` with its `args`
 * (UI-210): `command: ""` removes the binding of `keys` in `mode`. */
export interface KeymapOverride {
  readonly mode: Mode;
  readonly keys: string;
  readonly command: string;
  readonly args?: readonly string[];
}

/** `keys` with single spaces between tokens, as bindings are written. */
export function normalizeKeys(keys: string): string {
  return keys.trim().split(/\s+/).join(" ");
}

/**
 * The defaults with `overrides` applied one by one (UI-097): an entry replaces the binding with the same mode and
 * keys (keeping its place), `""` removes it, any other entry is added after the defaults. Later entries win. An entry
 * of `normal` speaks for Threads and View mode both: it also drops the bindings of its keys in `threads` and `view`
 * made before it (UI-095). The bindings an entry makes carry its `args` and `source`.
 */
export function mergeBindings(
  defaults: readonly Binding[],
  overrides: readonly KeymapOverride[],
  source?: Binding["source"],
): readonly Binding[] {
  if (overrides.length === 0) return defaults;
  let bindings: Binding[] = [...defaults];
  for (const override of overrides) {
    const keys = normalizeKeys(override.keys);
    const same = (binding: Binding) => binding.mode === override.mode && binding.keys === keys;
    if (override.mode === "normal") {
      bindings = bindings.filter((binding) => binding.keys !== keys || !sharesNormal(binding.mode));
    }
    if (override.command === "") {
      bindings = bindings.filter((binding) => !same(binding));
      continue;
    }
    const replacement: Binding = {
      mode: override.mode,
      keys,
      command: override.command,
      ...(override.args === undefined || override.args.length === 0 ? {} : { args: override.args }),
      ...(source === undefined ? {} : { source }),
    };
    const index = bindings.findIndex(same);
    if (index < 0) {
      bindings.push(replacement);
    } else {
      bindings[index] = replacement;
    }
  }
  return bindings;
}

/** The bindings the init files make (UI-262), applied after the workspace's: the user's, then the workspace's. */
export interface InitBindings {
  readonly user: readonly KeymapOverride[];
  readonly workspace: readonly KeymapOverride[];
}

export const NO_INIT_BINDINGS: InitBindings = { user: [], workspace: [] };

/** What a key sequence typed for `:describe-key` is (UI-264). */
export type Described =
  /** The keys so far start at least one binding: wait for the next. */
  | { readonly kind: "pending" }
  /** The bindings of exactly these keys, in every mode (none: not bound). */
  | { readonly kind: "done"; readonly keys: string; readonly bindings: readonly Binding[] };

/**
 * The bindings of `keys` (tokens separated by spaces) in any mode: complete as soon as a binding has exactly these
 * keys or none starts with them, like {@link KeymapMatcher} where a complete binding wins over longer ones.
 */
export function describeKeys(bindings: readonly Binding[], keys: string): Described {
  const exact = bindings.filter((binding) => binding.keys === keys);
  if (exact.length === 0 && bindings.some((binding) => binding.keys.startsWith(`${keys} `))) {
    return { kind: "pending" };
  }
  return { kind: "done", keys, bindings: exact };
}
