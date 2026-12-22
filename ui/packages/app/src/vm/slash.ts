/**
 * `/` commands of a pi thread (UI-975..UI-980). pi's `prompt()` runs the commands of its extensions, its skills
 * (`/skill:<name>`) and its prompt templates; the daemon announces those (`commands` event, `thread.commands`). pi's
 * own builtins (`/compact`, `/model`, `/tree`, …) belong to its interactive mode only: typed over the SDK they would
 * reach the model as plain text. The window therefore routes the builtins omfp has an equivalent for to it, refuses
 * the others with the reason instead of sending them, and lists both in the suggestions: the routed ones like any
 * command, the refused ones disabled with the reason.
 *
 * The announced commands are window commands too (UI-1083, UI-1084): the `:` line lists them as `:/<name>`, and
 * running one puts `/<name>` in the composer instead of sending it, so `:` finds every command while `/` stays the
 * composer's shortcut.
 */

import type { AvailableSlashCommand } from "@omfp/core";
import { strings } from "../strings/index.ts";

const text = strings.chat.composer.slash;

/**
 * pi 1.11.0's builtin commands (`BUILTIN_SLASH_COMMANDS` of `@earendil-works/pi-coding-agent`), in its order: handled by
 * its interactive mode, never by `prompt()`. Check the list again when pi is upgraded.
 */
export const PI_BUILTIN_COMMANDS: readonly string[] = [
  "settings",
  "model",
  "tree",
  "thinking",
  "scoped-models",
  "export",
  "import",
  "share",
  "bug",
  "copy",
  "name",
  "session",
  "changelog",
  "hotkeys",
  "fork",
  "clone",
  "trust",
  "login",
  "logout",
  "new",
  "compact",
  "resume",
  "reload",
  "quit",
];

/** What omfp does instead of sending a routed command to pi (UI-976). */
export type SlashRoute =
  /** Runs the window command `id` (`auth.login`, `thread.pickModel`, …) with `args`. */
  | { readonly type: "command"; readonly id: string; readonly args: readonly string[] }
  /** Forks the whole conversation into a new thread (`threads.fork`). */
  | { readonly type: "fork" };

/** What sending a draft does. */
export type SlashAction =
  /** `thread.prompt`: not a command, or one pi runs; `command` names the announced command sent (UI-1080). */
  | { readonly type: "send"; readonly command?: string }
  /** An omfp equivalent runs instead; `name` is the builtin as pi names it. */
  | { readonly type: "route"; readonly name: string; readonly route: SlashRoute }
  /** A builtin of pi's interactive mode only: nothing is sent, `message` says why (UI-977). */
  | { readonly type: "refuse"; readonly message: string };

const command = (id: string, args: readonly string[] = []): SlashRoute => ({ type: "command", id, args });

/** Splits arguments as the `:` command line does: on whitespace. */
const words = (args: string): string[] => args.split(/\s+/).filter((word) => word !== "");

/**
 * The builtins omfp routes (UI-976), by pi's name: the route for the arguments typed, `undefined` when omfp has none
 * for them (the builtin is then refused).
 */
const ROUTES: Readonly<Record<string, (args: string) => SlashRoute | undefined>> = {
  login: (args) => command("auth.login", words(args)),
  logout: (args) => command("auth.logout", words(args)),
  model: (args) => (args === "" ? command("thread.pickModel") : undefined),
  // The text stays one argument, as typed: the summary's focus (UI-910).
  compact: (args) => command("thread.compact", args === "" ? [] : [args]),
  fork: (args) => (args === "" ? { type: "fork" } : undefined),
  copy: (args) => (args === "" ? command("thread.copy") : undefined),
  export: (args) => (args === "" ? command("thread.export") : undefined),
  name: (args) => command("thread.rename", args === "" ? [] : [args]),
  new: (args) => (args === "" ? command("thread.new") : undefined),
  hotkeys: (args) => (args === "" ? command("help.open") : undefined),
  resume: (args) => (args === "" ? command("threads.pick") : undefined),
};

/** pi's `/name args`: the name ends at the first whitespace. */
function parseSlash(draft: string): { name: string; args: string } | undefined {
  if (!draft.startsWith("/") || draft.length === 1) {
    return undefined;
  }
  const body = draft.slice(1);
  const end = body.search(/\s/);
  return end === -1 ? { name: body, args: "" } : { name: body.slice(0, end), args: body.slice(end + 1).trim() };
}

/** Why a builtin of pi's interactive mode does nothing here, with the omfp way when there is one. */
function reason(name: string): string {
  const hint = text.hints[name];
  return hint === undefined ? text.tuiOnly : `${text.tuiOnly}; ${hint}`;
}

/** Whether `name` is the name or an alias of `entry`. */
function names(entry: AvailableSlashCommand, name: string): boolean {
  return entry.name === name || (entry.aliases?.includes(name) ?? false);
}

/**
 * What sending `draft` (trimmed, pastes expanded) does, given the thread's announced `commands` (UI-975..UI-977): an
 * announced command goes to pi whatever its name; a routed builtin runs its omfp equivalent; another builtin is
 * refused; everything else is sent as typed.
 */
export function slashAction(draft: string, commands: readonly AvailableSlashCommand[]): SlashAction {
  const parsed = parseSlash(draft);
  if (parsed === undefined) {
    return { type: "send" };
  }
  const name = parsed.name;
  const announced = commands.find((entry) => names(entry, name));
  if (announced !== undefined) {
    return { type: "send", command: announced.name };
  }
  if (!PI_BUILTIN_COMMANDS.includes(name)) {
    return { type: "send" };
  }
  const route = ROUTES[name]?.(parsed.args);
  if (route !== undefined) {
    return { type: "route", name, route };
  }
  return {
    type: "refuse",
    message: ROUTES[name] === undefined ? text.refused(name, reason(name)) : text.noArguments(name),
  };
}

/** The namespace of the window commands of the thread's announced `/` commands (UI-1083). */
export const SLASH_NAMESPACE = "slash";

/** One announced `/` command as a window command (UI-1083). */
export interface SlashLineCommand {
  /** `slash.<name>`. */
  readonly id: string;
  /** pi's name of the command. */
  readonly name: string;
  /** `/<name>` and `/<alias>`: what the `:` line takes. */
  readonly aliases: readonly string[];
  readonly title: string;
  readonly description: string;
}

/**
 * The thread's announced commands as window commands (UI-1083), in the daemon's order: `:/<name>` (and `:/<alias>`)
 * names each, its title is pi's description.
 */
export function slashLineCommands(commands: readonly AvailableSlashCommand[]): SlashLineCommand[] {
  return commands.map((announced) => ({
    id: `${SLASH_NAMESPACE}.${announced.name}`,
    name: announced.name,
    aliases: [announced.name, ...(announced.aliases ?? [])].map((name) => `/${name}`),
    title: announced.description ?? text.lineTitle(announced.name),
    description: text.lineDescription(announced.name),
  }));
}

/**
 * The draft once `:/<name> args` ran (UI-1084): `/<name>` and the arguments at its start, before the text typed; a
 * leading `/<word>` naming one of `commands` is replaced, the text after it kept. Ends with a space when nothing
 * follows, so the caret waits for the arguments.
 */
export function withSlashCommand(
  draft: string,
  name: string,
  args: readonly string[],
  commands: readonly AvailableSlashCommand[],
): string {
  const head = [`/${name}`, ...args].join(" ");
  const leading = /^\/(\S+)\s*/.exec(draft);
  const named = leading?.[1];
  const rest =
    leading !== null && named !== undefined && commands.some((entry) => names(entry, named))
      ? draft.slice(leading[0].length)
      : draft.trimStart();
  return rest === "" ? `${head} ` : `${head} ${rest}`;
}

/** One `/` command the composer offers (UI-978). */
export interface SlashEntry {
  readonly name: string;
  readonly aliases: readonly string[];
  readonly description: string | undefined;
  /** The usage hint of the command's argument. */
  readonly hint: string | undefined;
  /** A builtin of pi's interactive mode only: shown, not picked; `description` says why. */
  readonly disabled: boolean;
}

/**
 * The commands the composer offers (UI-978): the announced ones in the daemon's order, then pi's builtins no announced
 * command shadows, the routed ones described by what omfp does, the others disabled with the reason.
 */
export function slashEntries(commands: readonly AvailableSlashCommand[]): SlashEntry[] {
  const taken = new Set(commands.flatMap((announced) => [announced.name, ...(announced.aliases ?? [])]));
  const announced = commands.map((announced) => ({
    name: announced.name,
    aliases: announced.aliases ?? [],
    description: announced.description,
    hint: announced.input?.hint,
    disabled: false,
  }));
  const builtins = PI_BUILTIN_COMMANDS.filter((name) => !taken.has(name)).map((name) => {
    const routed = text.routed[name];
    return {
      name,
      aliases: [],
      description: routed ?? reason(name),
      hint: routed === undefined ? undefined : text.routedHints[name],
      disabled: routed === undefined,
    };
  });
  return [...announced, ...builtins];
}
