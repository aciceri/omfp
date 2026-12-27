/** PRT-655. Owned command presets at the wire, storage and window boundaries. No executable expressions. */
import { decode } from "@omfp/core";
import type {
  PaletteCommand,
  PaletteData,
  PaletteEditParams,
  PaletteItem,
  PaletteListParams,
  PaletteOperation,
  PaletteShortcut,
} from "./generated.ts";

const { str, int, bool, oneOf, where, bounded, exact, struct, optional, tagged } = decode;
const id = where(str, (s) => /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/.test(s));
const name = where(str, (s) => /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}$/.test(s));
const label = (max: number, allowEmpty = false) =>
  where(
    str,
    (s) =>
      s.length <= max &&
      (allowEmpty || !!s.trim()) &&
      ![...s].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127 || /[\u202a-\u202e\u2066-\u2069]/u.test(c)),
  );
const mode = oneOf(["normal", "threads", "view", "insert"]);
const revision = where(str, (s) => s === "initial" || /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(s));
const workspaceId = where(str, (s) => /^[a-f0-9]{26}$/.test(s));

export { id as presetId, label as presetText, revision as presetRevision, workspaceId as presetWorkspace };

const token =
  /^(?:Ctrl-)?(?:Alt-)?(?:Meta-)?(?:Shift-)?(?:[a-z0-9]|Space|F(?:[1-9]|1\d|2[0-4])|Arrow(?:Up|Down|Left|Right)|Home|End|PageUp|PageDown)$/;
const enterToken = /^(?:Ctrl-)?(?:Alt-)?(?:Meta-)?(?:Shift-)?Enter$/;
const recovery = new Set(["Ctrl-c", "Meta-c", "Meta-v", "Meta-x", "Meta-z", "Ctrl-v", "Ctrl-x", "Ctrl-z"]);
/** The matcher's literal tokens, including Space leaders. Inside text inputs only single explicit chords or Enter chords apply (UI-1987). */
function assignable(s: PaletteShortcut) {
  const parts = s.keys.split(" ");
  if (s.mode === "insert") {
    if (parts.length !== 1) return false;
    if (enterToken.test(s.keys)) return true;
    return (
      !recovery.has(s.keys) &&
      token.test(s.keys) &&
      !/Shift-[0-9]$/.test(s.keys) &&
      !(/Shift-[a-z]$/.test(s.keys) && !/Ctrl-|Meta-/.test(s.keys)) &&
      /^(?:Ctrl-|(?:Alt-)?Meta-|F\d)/.test(s.keys)
    );
  }
  return (
    parts.length <= 4 &&
    !parts.some(
      (p) =>
        recovery.has(p) ||
        !(token.test(p) || /^[A-Z]$/.test(p)) ||
        /Shift-[0-9]$/.test(p) ||
        (/Shift-[a-z]$/.test(p) && !/Ctrl-|Meta-/.test(p)),
    )
  );
}
export function overlappingKeys(a: Pick<PaletteShortcut, "keys">, b: Pick<PaletteShortcut, "keys">) {
  return a.keys === b.keys || a.keys.startsWith(`${b.keys} `) || b.keys.startsWith(`${a.keys} `);
}
const shortcut = where(exact(struct({ mode, keys: label(100), replaces: optional(name) })), assignable);
export const PaletteAction: decode.Decoder<PaletteItem> = exact(
  struct({
    id,
    title: label(96),
    command: where(name, (s) => !s.startsWith("quick.")),
    args: optional(bounded(label(512, true), 12)),
    keywords: optional(bounded(label(48), 12)),
    pinned: optional(bool),
    shortcuts: optional(bounded(shortcut, 6)),
  }),
);
export const PaletteChange: decode.Decoder<PaletteOperation> = tagged("kind", {
  put: exact(struct({ kind: oneOf(["put"]), action: PaletteAction })),
  remove: exact(struct({ kind: oneOf(["remove"]), id })),
  reset: exact(struct({ kind: oneOf(["reset"]) })),
  undo: exact(struct({ kind: oneOf(["undo"]) })),
});
/** Each binding contributes to at most two modes, each sequence to at most four prefixes. */
function consistent(actions: readonly PaletteItem[]) {
  if (new Set(actions.map((a) => a.id)).size !== actions.length) return false;
  const matches = new Set<string>(),
    prefix = new Set<string>();
  for (const action of actions)
    for (const { mode, keys } of action.shortcuts ?? []) {
      for (const effective of mode === "normal" ? ["threads", "view"] : [mode]) {
        let chord = effective;
        for (const part of keys.split(" ")) {
          if (matches.has(chord)) return false;
          prefix.add(chord);
          chord += ` ${part}`;
        }
        if (prefix.has(chord) || matches.has(chord)) return false;
        matches.add(chord);
      }
    }
  return JSON.stringify(actions).length <= 32768;
}
export const PaletteItems = where(bounded(PaletteAction, 64), consistent);
export const PaletteSnapshot: decode.Decoder<PaletteData> = exact(
  struct({ revision, actions: PaletteItems, canUndo: bool }),
);
export const PaletteListRequest: decode.Decoder<PaletteListParams> = exact(
  struct({ workspaceId, query: optional(label(128, true)), offset: optional(where(int, (n) => n >= 0 && n <= 512)) }),
);
export const PaletteEditRequest: decode.Decoder<PaletteEditParams> = exact(
  struct({ workspaceId, expected: revision, change: PaletteChange }),
);
const key = exact(struct({ keys: label(100), mode: oneOf(["normal", "threads", "view", "insert", "cmdline"]) }));
export const PaletteCommands: decode.Decoder<readonly PaletteCommand[]> = bounded(
  exact(
    struct({
      id: name,
      title: label(400),
      aliases: bounded(label(100), 16),
      keys: bounded(key, 24),
    }),
  ),
  512,
);
