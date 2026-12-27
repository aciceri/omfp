/**
 * The composer (UI-060..064): send mode while busy, `/` command completion, `@` file completion (UI-732), key bindings,
 * omp's word completion as ghost text (UI-175..UI-177), attachments (UI-2092), drafts restored after an abort or a failed
 * send (including overlapping failures, UI-1974), and `Ctrl-C` clearing the draft, then aborting (UI-063).
 */

import type { AvailableSlashCommand, ImageContent, ThreadState } from "@omfp/core";
import type { PromptBehavior } from "@omfp/protocol";
import { MAC } from "../keymap/keymap.ts";
import type { Draft } from "../sdk/index.ts";
import { isObject } from "../sdk/json.ts";
import { strings } from "../strings/index.ts";
import { expandDraft, expandPastes, tokenSpans } from "./paste.ts";
import { slashEntries } from "./slash.ts";

/** Most suggestions shown at once. */
const MAX_SUGGESTIONS = 8;

/** Images or other files are attached. */
function hasAttachments({ images, files }: Draft): boolean {
  return images.length > 0 || (files !== undefined && files.length > 0);
}

/** Nothing to send. */
export function isBlank(draft: Draft): boolean {
  return draft.text.trim() === "" && !hasAttachments(draft);
}

/** Not even whitespace typed, and nothing attached. */
export function isEmpty(draft: Draft): boolean {
  return draft.text === "" && !hasAttachments(draft);
}

/**
 * The text sent for `draft`: its pastes expanded, then a line naming each attached file by its path (UI-2092). The path
 * is plain, as `@` completion inserts it (UI-1711), and quoted when it has whitespace; the words before it keep a
 * message of files alone from reading as a `/` command.
 */
export function promptText({ text, pastes, files = [] }: Draft): string {
  const named = files.map(({ path }) => strings.chat.composer.attachedFile(/\s/u.test(path) ? `"${path}"` : path));
  return [expandPastes(text, pastes).trim(), named.join("\n")].filter((part) => part !== "").join("\n\n");
}

/** Fewer words than this may well be typed again at one touch, from a keyboard's suggestions. */
const ECHO_MIN_WORDS = 4;
/** Input events that put in a whole text because the user asked for it. */
const DELIBERATE_INPUT = new Set(["insertFromPaste", "insertFromDrop", "insertFromYank", "historyUndo", "historyRedo"]);

/**
 * Whether an input event that left `value` in an empty composer is the keyboard writing back the message just `sent`
 * (UI-2095): iOS keeps its dictation and autocorrection of a field a script has cleared, and can put the whole text in
 * again. Nobody types that many words in one event. Case, punctuation and spacing may differ: dictation revises them.
 */
export function isSentEcho(sent: string, value: string, inputType: string): boolean {
  if (DELIBERATE_INPUT.has(inputType)) return false;
  const words = (text: string) => text.toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
  const before = words(sent);
  return before.length >= ECHO_MIN_WORDS && before.join(" ") === words(value).join(" ");
}

/** Whether `draft` is a `!command` with files attached: the shell would run the lines naming them (UI-2092). */
export function isShellWithFiles(draft: Draft): boolean {
  return draft.files !== undefined && draft.files.length > 0 && draft.text.trimStart().startsWith("!");
}

/** The agent is working: messages sent now are queued (UI-061). */
export function isBusy(state: ThreadState): boolean {
  return !state.settled;
}
/** The compact activity shown over a busy thread's composer (UI-1274). */
export type ThreadActivity =
  | { readonly key: string; readonly kind: "awaiting" }
  | { readonly key: string; readonly kind: "thinking"; readonly preview?: string }
  | { readonly key: string; readonly kind: "tool"; readonly name: string; readonly intent?: string }
  | { readonly key: "working"; readonly kind: "working" };

/**
 * The most specific live activity known for a busy thread: a question waiting for the user (an approval, `ask`, …,
 * UI-1051), then an executing tool, then its streamed thinking block (with a plain-text preview of its latest line
 * when it has one), otherwise generic work. Settled history has no live activity (UI-1274).
 */
export function activityOf(state: ThreadState): ThreadActivity | undefined {
  if (state.settled) {
    return undefined;
  }
  const waiting = state.interactions[0];
  if (waiting !== undefined) {
    return { key: `awaiting/${waiting.id}`, kind: "awaiting" };
  }
  for (let index = state.tools.length - 1; index >= 0; index -= 1) {
    const tool = state.tools[index];
    if (
      tool !== undefined &&
      (tool.status === "pending" || tool.status === "running" || tool.background?.state === "running")
    ) {
      return {
        key: `tool/${tool.tool_call_id}`,
        kind: "tool",
        name: tool.tool_name,
        ...(tool.intent === null || tool.intent === undefined || tool.intent === "" ? {} : { intent: tool.intent }),
      };
    }
  }
  const streaming = state.streaming;
  const content = streaming?.message.content;
  if (streaming !== null && content !== undefined) {
    for (let index = content.length - 1; index >= 0; index -= 1) {
      const block = content[index];
      if (block?.type === "thinking") {
        const preview = reasoningPreview(block.thinking ?? "");
        return {
          key: `thinking/${streaming.message_id}/${index}`,
          kind: "thinking",
          ...(preview === undefined ? {} : { preview }),
        };
      }
    }
  }
  return { key: "working", kind: "working" };
}

/** Longest reasoning preview kept; the activity row ellipsizes it further to its width (UI-1274). */
const PREVIEW_MAX = 200;

/**
 * The latest line of streamed reasoning as one line of plain text: Markdown heading, quote and list markers,
 * emphasis, code and link syntax dropped, whitespace collapsed, bounded to {@link PREVIEW_MAX} characters. Only the
 * tail of the text is scanned, so a long block costs no more than its last lines. `undefined` when nothing readable
 * remains (UI-1274).
 */
export function reasoningPreview(thinking: string): string | undefined {
  let end = thinking.length;
  while (end > 0) {
    const start = thinking.lastIndexOf("\n", end - 1) + 1;
    const line = plainLine(thinking.slice(start, end));
    if (line !== "") {
      return line.length > PREVIEW_MAX ? `${line.slice(0, PREVIEW_MAX - 1).trimEnd()}…` : line;
    }
    end = start - 1;
  }
  return undefined;
}

/** One Markdown line without its syntax, cheaply: no full parse, only the markers a reasoning summary uses. */
function plainLine(line: string): string {
  return line
    .replace(/^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+[.)]\s+)*/, "")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[*`~]+/g, "")
    .replace(/(^|[^\p{L}\p{N}_])_+|_+(?=[^\p{L}\p{N}_]|$)/gu, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * There is something to interrupt: the agent works or messages wait in the queue. `Ctrl-C` then aborts (UI-063,
 * UI-368); Esc never does, it only leaves the composer (UI-095).
 */
export function canAbort(state: ThreadState): boolean {
  return isBusy(state) || state.queue.steering.length > 0 || state.queue.follow_up.length > 0;
}

/** What the send action does: a new turn when idle; while busy queued until the turn ends, or steered into it. */
export type SendMode = "prompt" | "follow-up" | "steer";

/** Busy threads steer into the running turn unless the queue modifier (Ctrl, ⌘ or Shift with Enter) is held. */
export function sendMode(busy: boolean, queueModifier: boolean): SendMode {
  if (!busy) {
    return "prompt";
  }
  return queueModifier ? "follow-up" : "steer";
}

/** The `behavior` of `thread.prompt`. */
export function behavior(mode: SendMode): PromptBehavior | undefined {
  switch (mode) {
    case "prompt":
      return undefined;
    case "follow-up":
      return "followUp";
    case "steer":
      return "steer";
  }
}

/** The other busy mode, offered as a second button. */
export function alternative(mode: SendMode): SendMode | undefined {
  switch (mode) {
    case "prompt":
      return undefined;
    case "follow-up":
      return "steer";
    case "steer":
      return "follow-up";
  }
}

/** Modifier keys held with a key. */
export interface Modifiers {
  readonly shift: boolean;
  readonly alt: boolean;
  readonly ctrl: boolean;
  readonly meta: boolean;
}

/**
 * The modifier that turns a busy send into a queued follow-up: Ctrl or ⌘ (Shift too). Alt with Enter is a new line,
 * also on macOS, where Option+Enter arrives as `Enter` with `altKey`.
 */
export function queueModifier(modifiers: Modifiers): boolean {
  return !modifiers.alt && (modifiers.shift || modifiers.ctrl || modifiers.meta);
}

/** The keys that queue a follow-up, as the chips show them: `⌘`+Enter on macOS, Ctrl+Enter elsewhere. */
export function queueKeys(mac = MAC): string {
  return mac ? "Meta-Enter" : "Ctrl-Enter";
}

/** A binding shape needed to resolve composer insert-mode keys (UI-1987). */
export interface ComposerBinding {
  readonly mode: string;
  readonly keys: string;
  readonly command: string;
  readonly source?: string;
}

/**
 * Effective `insert`-mode bindings targeting `commandId` (directly or via a palette preset mapped by `targetOf`),
 * with custom layers ordered before defaults so UI chips show overrides first (UI-148, UI-1987).
 */
export function composerCommandKeys(
  bindings: readonly ComposerBinding[] | undefined,
  commandId: string,
  targetOf: (id: string) => string = (id) => id,
): readonly string[] {
  if (bindings === undefined) {
    return [];
  }
  const overrides: string[] = [];
  const defaults: string[] = [];
  for (const binding of bindings) {
    if (binding.mode !== "insert" || targetOf(binding.command) !== commandId) {
      continue;
    }
    if (binding.source === undefined) {
      defaults.push(binding.keys);
    } else {
      overrides.push(binding.keys);
    }
  }
  return [...overrides, ...defaults];
}

/** Whether `modifiers` matches any `Enter` chord currently bound to `composer.queue` (UI-1987). */
export function composerQueueModifier(modifiers: Modifiers, queueBindings: readonly string[] | undefined): boolean {
  if (queueBindings === undefined) {
    return queueModifier(modifiers);
  }
  if (!modifiers.ctrl && !modifiers.alt && !modifiers.meta && !modifiers.shift) {
    return false;
  }
  const chord = `${modifiers.ctrl ? "Ctrl-" : ""}${modifiers.alt ? "Alt-" : ""}${modifiers.meta ? "Meta-" : ""}${modifiers.shift ? "Shift-" : ""}Enter`;
  return queueBindings.includes(chord);
}

const DEFAULT_QUEUE_KEYS = new Set(["Ctrl-Enter", "Meta-Enter", "Shift-Enter", "Ctrl-q"]);

/** The key chip to display for `composer.queue` (UI-061, UI-148, UI-1987). */
export function preferredQueueKey(queueBindings: readonly string[] | undefined, mac = MAC): string {
  const platform = queueKeys(mac);
  if (queueBindings === undefined || queueBindings.length === 0) {
    return platform;
  }
  const first = queueBindings[0];
  if (first !== undefined && !DEFAULT_QUEUE_KEYS.has(first)) {
    return first;
  }
  return queueBindings.includes(platform) ? platform : (first ?? platform);
}

/** The key chip to display for `composer.newline` (UI-060, UI-148, UI-1987). */
export function preferredNewlineKey(newlineBindings: readonly string[] | undefined): string {
  return newlineBindings?.[0] ?? "Alt-Enter";
}

/** The key chip to display for `composer.send` (UI-060, UI-148, UI-1987). */
export function preferredSendKey(sendBindings: readonly string[] | undefined): string {
  return sendBindings?.[0] ?? "Enter";
}

/** Ctrl+Q: queue a follow-up, as in omp's TUI. */
function isQueueChord(key: string, modifiers: Modifiers): boolean {
  return key.toLowerCase() === "q" && modifiers.ctrl && !modifiers.alt && !modifiers.meta && !modifiers.shift;
}

/** What a key press in the composer does. */
export type KeyAction =
  /** Let the text area handle it (typing). */
  | { readonly type: "none" }
  /** Alt+Enter: insert a line break at the caret. */
  | { readonly type: "newline" }
  /** An auto-repeated Enter: swallowed, so holding the key sends one message, not one per repeat. */
  | { readonly type: "ignore" }
  | { readonly type: "send"; readonly mode: SendMode }
  /** Esc: leave the composer (`focus.leave`, UI-095), busy or not; it never aborts (UI-063). */
  | { readonly type: "leave" }
  /** Tab with suggestions: complete the first one. */
  | { readonly type: "complete" }
  /** Tab (`space`) or ArrowRight with a word completion shown: insert it (UI-176). */
  | { readonly type: "accept"; readonly space: boolean };

/** What the composer knows when a key is pressed. */
export interface KeyContext {
  readonly busy: boolean;
  readonly hasSuggestions: boolean;
  /** The key is auto-repeating (`KeyboardEvent.repeat`). */
  readonly repeat?: boolean;
  /**
   * A touch screen (`pointer: coarse`, UI-421): Enter is left to the text area (a line break) and the send button
   * sends. With Shift too: iOS's keyboard turns Shift on by itself at the start of a sentence.
   */
  readonly touch?: boolean;
  /** A word completion shows after the caret (UI-175). */
  readonly ghost?: boolean;
}

/** The composer's key bindings. */
export function keyAction(key: string, modifiers: Modifiers, context: KeyContext): KeyAction {
  switch (key) {
    case "Enter":
      if (modifiers.alt) {
        return { type: "newline" };
      }
      if (context.touch === true && !modifiers.ctrl && !modifiers.meta) {
        return { type: "none" };
      }
      return context.repeat === true
        ? { type: "ignore" }
        : { type: "send", mode: sendMode(context.busy, queueModifier(modifiers)) };
    case "Escape":
      return { type: "leave" };
    case "Tab":
    case "ArrowRight": {
      if (key === "Tab" && context.hasSuggestions && !modifiers.shift) {
        return { type: "complete" };
      }
      const plain = !modifiers.shift && !modifiers.alt && !modifiers.ctrl && !modifiers.meta;
      return context.ghost === true && plain ? { type: "accept", space: key === "Tab" } : { type: "none" };
    }
    default:
      if (context.busy && isQueueChord(key, modifiers)) {
        return context.repeat === true ? { type: "ignore" } : { type: "send", mode: "follow-up" };
      }
      return { type: "none" };
  }
}

/** The word omp's word completion extends (`wordQueryAt`): letters, combining marks, apostrophes. */
const WORD_TAIL = /[\p{L}\p{M}']+$/u;

/**
 * The word completed at `cursor` in `text` (UI-175): the letters, marks and apostrophes ending exactly at the caret, as
 * omp finds it, when the caret ends its line (the ghost then covers no text) and is neither in a `@` file mention
 * (UI-732) nor in the bare `/command` token (UI-060), which their suggestion lists complete; `undefined` otherwise.
 */
export function wordAt(text: string, cursor: number): string | undefined {
  const next = text[cursor];
  if (
    cursor <= 0 ||
    cursor > text.length ||
    (next !== undefined && next !== "\n") ||
    fileMention(text, cursor) !== undefined ||
    (text.startsWith("/") && !/\s/.test(text.slice(0, cursor)))
  ) {
    return undefined;
  }
  return WORD_TAIL.exec(text.slice(0, cursor))?.[0];
}

/** A word completion shown as ghost text (UI-175): `suffix` completes the word ending at `cursor` in `text`. */
export interface WordGhost {
  readonly text: string;
  readonly cursor: number;
  readonly suffix: string;
}

/** The ghost of a `prompts.predict_word` answer for `text` and `cursor`; none without a suffix. */
export function wordGhost(text: string, cursor: number, suffix: string | null | undefined): WordGhost | undefined {
  return suffix === null || suffix === undefined || suffix === "" ? undefined : { text, cursor, suffix };
}

/** What becomes of a shown ghost after an edit or a caret move (UI-175, UI-177). */
export type GhostChange =
  /** It still shows: unchanged, or narrowed to the rest of its suffix the user is typing. */
  | { readonly type: "keep"; readonly ghost: WordGhost }
  /** The user typed all of it: it is gone, neither accepted nor refused. */
  | { readonly type: "typed" }
  /** The user typed past it (a character not continuing it, a deletion, a caret move): gone, refused. */
  | { readonly type: "past" };

/**
 * `ghost` once the text is `text` and the caret `cursor` (UI-175, UI-177): kept while they are unchanged; narrowed
 * when the edit typed the start of its suffix at the caret (case-insensitively, as omp projects it); otherwise gone.
 */
export function followGhost(ghost: WordGhost, text: string, cursor: number): GhostChange {
  if (text === ghost.text && cursor === ghost.cursor) {
    return { type: "keep", ghost };
  }
  const typed = text.length - ghost.text.length;
  if (
    typed <= 0 ||
    typed > ghost.suffix.length ||
    cursor !== ghost.cursor + typed ||
    !text.startsWith(ghost.text.slice(0, ghost.cursor)) ||
    !text.endsWith(ghost.text.slice(ghost.cursor)) ||
    text.slice(ghost.cursor, cursor).toLocaleLowerCase() !== ghost.suffix.slice(0, typed).toLocaleLowerCase()
  ) {
    return { type: "past" };
  }
  if (typed === ghost.suffix.length) {
    return { type: "typed" };
  }
  return { type: "keep", ghost: { text, cursor, suffix: ghost.suffix.slice(typed) } };
}

/** The text after accepting `ghost` (UI-176): its suffix, then a space with `space`, at the caret, the caret after them. */
export function acceptGhost(ghost: WordGhost, space: boolean): { text: string; caret: number } {
  const inserted = space ? `${ghost.suffix} ` : ghost.suffix;
  return {
    text: `${ghost.text.slice(0, ghost.cursor)}${inserted}${ghost.text.slice(ghost.cursor)}`,
    caret: ghost.cursor + inserted.length,
  };
}

/** One `/` completion. */
export interface Suggestion {
  readonly name: string;
  readonly description: string | undefined;
  /** The usage hint of the command's argument. */
  readonly hint: string | undefined;
  /** Known not to work over omp's RPC: shown with the reason as its description, never picked (UI-978). */
  readonly disabled: boolean;
}

/**
 * Commands matching the draft while it is a bare `/prefix` (no space yet): names first, then aliases, in the order of
 * `thread.commands` (kept fresh by `available_commands_update`, UI-060) followed by omp's TUI-only builtins
 * ({@link slashEntries}); the disabled ones after the others (UI-978).
 */
export function slashSuggestions(draft: string, commands: readonly AvailableSlashCommand[]): Suggestion[] {
  if (!draft.startsWith("/")) {
    return [];
  }
  const prefix = draft.slice(1);
  if (/\s/.test(prefix)) {
    return [];
  }
  const entries = slashEntries(commands);
  const byName = entries.filter((entry) => entry.name.startsWith(prefix));
  const byAlias = entries.filter(
    (entry) => !entry.name.startsWith(prefix) && entry.aliases.some((alias) => alias.startsWith(prefix)),
  );
  const matching = [...byName, ...byAlias];
  return [...matching.filter((entry) => !entry.disabled), ...matching.filter((entry) => entry.disabled)]
    .slice(0, MAX_SUGGESTIONS)
    .map(({ name, description, hint, disabled }) => ({ name, description, hint, disabled }));
}

/** The draft text after picking `suggestion`. */
export function complete(suggestion: Suggestion): string {
  return `/${suggestion.name} `;
}

/** What ends a `@` file mention before the caret, as in omp's TUI editor: whitespace, quotes and `=`. */
const MENTION_DELIMITER = /[\s"'=]/;

/** A `@` file mention being typed: `text.slice(start, end)` is replaced when a file is picked (UI-732). */
export interface FileMention {
  /** The index of the `@`. */
  readonly start: number;
  /** The caret. */
  readonly end: number;
  /** The fuzzy query typed after `@` (or `@"`). */
  readonly query: string;
  /** Typed as `@"…`: the picked path is quoted, as omp's TUI does. */
  readonly quoted: boolean;
}

/**
 * The `@` file mention ending at `caret` (UI-732), as omp's TUI finds it: the `@` starts a token (at the line's start or
 * after a space, a quote or `=`, so an e-mail address is no mention), the query runs to the caret; `@"` opens a quoted
 * one, which may contain spaces until its closing quote.
 */
export function fileMention(text: string, caret: number): FileMention | undefined {
  const end = Math.min(Math.max(caret, 0), text.length);
  const lineStart = text.lastIndexOf("\n", end - 1) + 1;
  const line = text.slice(lineStart, end);
  let quote: number | undefined;
  for (let index = 0; index < line.length; index += 1) {
    if (line[index] === '"') {
      quote = quote === undefined ? index : undefined;
    }
  }
  if (
    quote !== undefined &&
    line[quote - 1] === "@" &&
    (quote === 1 || MENTION_DELIMITER.test(line[quote - 2] ?? ""))
  ) {
    return { start: lineStart + quote - 1, end, query: line.slice(quote + 1), quoted: true };
  }
  let tokenStart = line.length;
  while (tokenStart > 0 && !MENTION_DELIMITER.test(line[tokenStart - 1] ?? "")) {
    tokenStart -= 1;
  }
  return line[tokenStart] === "@"
    ? { start: lineStart + tokenStart, end, query: line.slice(tokenStart + 1), quoted: false }
    : undefined;
}

/**
 * The text after picking the workspace-relative `path` for `mention`, with the caret after it (UI-1711): the plain
 * path as pi's TUI inserts it, without the `@` (pi's file tools take a leading `@` as part of the name), `"path" ` when
 * the path has whitespace (Unicode too: the composer trims what it sends) or the mention was quoted, and `./!…` for a path that would read as a `!command`; the text
 * after the caret stays.
 */
export function completeFile(text: string, mention: FileMention, path: string): { text: string; caret: number } {
  const plain = path.startsWith("!") ? `./${path}` : path;
  const inserted = mention.quoted || /\s/u.test(plain) ? `"${plain}" ` : `${plain} `;
  return {
    text: `${text.slice(0, mention.start)}${inserted}${text.slice(mention.end)}`,
    caret: mention.start + inserted.length,
  };
}

/**
 * Whether `path` still matches `query` as `workspaces.find_file { fuzzy: true }` does (a case-insensitive subsequence,
 * whitespace ignored): narrows the last answer while the next one is on its way (UI-732).
 */
export function fuzzyMatches(query: string, path: string): boolean {
  const lower = path.toLowerCase();
  let at = 0;
  for (const letter of query.toLowerCase()) {
    if (/\s/.test(letter)) {
      continue;
    }
    const found = lower.indexOf(letter, at);
    if (found < 0) {
      return false;
    }
    at = found + letter.length;
  }
  return true;
}

/**
 * The file suggestions for `query` (UI-732): the answer's paths when it was for `query`, else those of an older
 * answer still matching it; at most {@link MAX_SUGGESTIONS}.
 */
export function fileSuggestions(query: string, answer: { query: string; paths: readonly string[] }): string[] {
  const paths = answer.query === query ? answer.paths : answer.paths.filter((path) => fuzzyMatches(query, path));
  return paths.slice(0, MAX_SUGGESTIONS);
}

/** The commands of a `thread.commands` result (`{ commands }`), for a thread whose state has none yet. */
export function commandsOf(result: unknown): AvailableSlashCommand[] {
  if (!isObject(result) || !Array.isArray(result.commands)) {
    return [];
  }
  return result.commands.filter(
    (command): command is AvailableSlashCommand => isObject(command) && typeof command.name === "string",
  );
}

/**
 * The draft after an abort: the restored steering and follow-up texts, oldest first, then what was being typed, one
 * blank line apart (UI-063).
 */
export function restoreDraft(draft: string, steering: readonly string[], followUp: readonly string[]): string {
  return [...steering, ...followUp, draft]
    .map((text) => text.trimEnd())
    .filter((text) => text.trim() !== "")
    .join("\n\n");
}

/** Restore one failed send or cleared draft before newer work (UI-064, UI-357). */
export function restoreFailedPrompt(draft: Draft, failed: Draft): Draft {
  return restoreFailedPrompts(draft, [failed]);
}

/** Combine the submissions in their original order without rebuilding intermediate drafts (UI-1974).
 * Keep the first set of chips unless an earlier literal token would steal one. Other pastes
 * expand in their own draft, where the numbers still identify the right text. */
export function restoreFailedPrompts(draft: Draft, failed: readonly Draft[]): Draft {
  if (failed.length === 0) return draft;
  const all = [...failed, draft];
  const first = all.findIndex((part) => part.pastes.length > 0);
  const chips = all[first]?.pastes ?? [];
  const keep = all.some((part, i) => i < first && tokenSpans(part.text, chips).length > 0) ? -1 : first;
  const texts = all.map((part, i) => {
    const text = i === keep || part.pastes.length === 0 ? part.text : expandDraft(part).text;
    // Drop trailing separators from submitted commands. Keep the unfinished draft exactly as typed.
    return i === failed.length ? text : text.trimEnd();
  });
  const files = all.flatMap((part) => part.files ?? []);
  return {
    text: texts.filter((text) => text !== "").join("\n\n"),
    images: all.flatMap((part) => part.images),
    pastes: keep < 0 ? [] : [...chips],
    ...(files.length === 0 ? {} : { files }),
  };
}

/** A second `Ctrl-C` within this many milliseconds of the one that cleared the draft aborts (UI-063). */
export const INTERRUPT_WINDOW_MS = 1000;

/** What `Ctrl-C` in the composer does (UI-063). */
export type Interrupt = "clear" | "abort";

/**
 * `Ctrl-C` at `now` (UI-063): clears a non-empty draft; aborts on an empty one, or when the previous `Ctrl-C`
 * (`lastPress`) was at most {@link INTERRUPT_WINDOW_MS} ago.
 */
export function interruptAction(draft: Draft, now: number, lastPress: number | undefined): Interrupt {
  if (lastPress !== undefined && now - lastPress <= INTERRUPT_WINDOW_MS) {
    return "abort";
  }
  return isEmpty(draft) ? "abort" : "clear";
}

/** The draft after `u` restored the draft `Ctrl-C` cleared, put back as a failed prompt is (UI-063). */
export function restoreCleared(draft: Draft, cleared: Draft): Draft {
  return restoreFailedPrompt(draft, cleared);
}

/** The texts of a `thread.abort` result (`{ steering: [{ text }], followUp: [{ text }] }`). */
export function restoredTexts(result: unknown): { steering: string[]; followUp: string[] } {
  const texts = (list: unknown) =>
    Array.isArray(list)
      ? list.flatMap((entry) => (isObject(entry) && typeof entry.text === "string" ? [entry.text] : []))
      : [];
  return isObject(result)
    ? { steering: texts(result.steering), followUp: texts(result.followUp) }
    : { steering: [], followUp: [] };
}

/** The images of a `thread.abort` result's messages (`images` of each), steering first, oldest first (UI-1082). */
export function restoredImages(result: unknown): ImageContent[] {
  if (!isObject(result)) {
    return [];
  }
  return [result.steering, result.followUp].flatMap((list) =>
    Array.isArray(list)
      ? list.flatMap((entry) =>
          isObject(entry) && Array.isArray(entry.images)
            ? entry.images.filter((image): image is ImageContent => isObject(image) && image.type === "image")
            : [],
        )
      : [],
  );
}

/** An image attachment from pasted or dropped bytes; `undefined` for anything but `image/*` (UI-060). */
export function imageAttachment(mime: string, bytes: Uint8Array): ImageContent | undefined {
  return mime.startsWith("image/") ? { type: "image", data: base64(bytes), mimeType: mime } : undefined;
}

/** Standard base64 with padding. */
export function base64(bytes: Uint8Array): string {
  const chunk = 0x8000;
  let binary = "";
  for (let start = 0; start < bytes.length; start += chunk) {
    binary += String.fromCharCode(...bytes.subarray(start, start + chunk));
  }
  return btoa(binary);
}
