/**
 * Daemon-wide settings and the user theme (DMN-009, DMN-075, UI-097, PRT-231), from the user's config folder
 * (`KernelPaths.configDir`, `~/.config/omfp-next` by default; never `~/.config/omfp`):
 *
 * - `config.toml`: `[ui]` (density, font_size, motion, notifications, theme, show_xdev_notices, skin, recent_threads,
 *   live_voice, `[ui.fonts]`), `[keymap]` (normal mode) and `[keymap.threads|view|insert|cmdline]` (bindings over the
 *   defaults; `""` unbinds), and `[daemon] delete_archived_after` (DMN-395). `settings.get` answers them;
 *   `settings.set` merges a patch into the file keeping its comments, other keys and order, checks the result parses,
 *   and publishes it (`settings_changed`). Other `[daemon]` keys are this daemon's command line's business and ignored.
 * - `theme.css`: the user's CSS; `theme.get` / `theme.set` (at most 1 MiB; `null` clears it), published as
 *   `theme_changed`, served at `/theme.css` while `[ui] theme` is `matugen` (else an empty stylesheet).
 *
 * Both files are read at start and again when they change on disk (polled every {@link POLL_MS}): an invalid config file
 * keeps the previous settings and reports why in `Settings.error`. Without a config folder (tests) both live in memory.
 */

import { existsSync, mkdirSync, readFileSync, unwatchFile, watchFile, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { KeymapEntry, KeymapMode, SetSettingsParams, Settings, Theme, UiSettings } from "@omfp/protocol";
import type { KernelContext } from "../kernel/context.ts";
import { Params } from "../kernel/errors.ts";
import { RpcFailure } from "../rpc.ts";
import { setKey, tomlValue } from "./settings/toml.ts";

const CONFIG_FILE = "config.toml";
const THEME_FILE = "theme.css";
/** How often the files are checked for changes. */
const POLL_MS = 500;
/** Largest theme accepted, in bytes. */
const MAX_THEME_BYTES = 1024 * 1024;
/** Accepted `[ui] font_size` values in px. */
const FONT_SIZE = { min: 10, max: 28 };
/** Largest `[ui] recent_threads` count. */
const RECENT_THREADS_MAX = 100;
/** How long archived threads stay by default (DMN-395). */
const DEFAULT_DELETE_ARCHIVED_AFTER = "7d";
const ARCHIVED_UNITS: Record<string, number> = { m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 };

/** The values each `[ui]` enum key takes. */
const UI_ENUMS: Record<string, readonly string[]> = {
  density: ["compact", "normal"],
  motion: ["full", "reduced", "none"],
  notifications: ["always", "never", "background"],
  skin: ["crush", "boring"],
  theme: [
    "synth",
    "catppuccin",
    "gruvbox",
    "tokyo-night",
    "nord",
    "solarized",
    "rose-pine",
    "graphite",
    "paper",
    "clay",
    "primer",
    "accent",
    "matugen",
  ],
  live_voice: [
    "arbor",
    "aube",
    "breeze",
    "bubbie",
    "cove",
    "ember",
    "haetsal",
    "hanul",
    "himari",
    "juniper",
    "leher",
    "maple",
    "marin",
    "miko",
    "neer",
    "porto",
    "rindo",
    "rio",
    "rivage",
    "selva",
    "sol",
    "sonna",
    "spruce",
    "tinta",
    "vale",
    "viola",
  ],
};
/** `[ui]` keys and the `UiSettings` field each fills. */
const UI_KEYS: Record<string, keyof UiSettings> = {
  density: "density",
  font_size: "fontSize",
  motion: "motion",
  notifications: "notifications",
  theme: "theme",
  show_xdev_notices: "showXdevNotices",
  skin: "skin",
  recent_threads: "recentThreads",
  live_voice: "liveVoice",
  fonts: "fonts",
};
const FONT_KEYS = ["prose", "ui", "code"] as const;
/** `[keymap]` sub-tables and their modes; plain `[keymap]` keys are `normal` mode. */
const KEYMAP_TABLES: Record<string, KeymapMode> = {
  threads: "threads",
  view: "view",
  insert: "insert",
  cmdline: "cmdline",
};

/** What the config folder holds now. */
interface Current {
  /** The config file's text (`""` without one). */
  text: string;
  settings: Settings;
  /** Milliseconds archived threads stay, `undefined` to keep them. */
  deleteArchivedAfterMs: number | undefined;
  theme: Theme;
}

const states = new WeakMap<KernelContext, Current>();

export function install(k: KernelContext): void {
  const dir = k.paths.configDir;
  const configFile = dir === undefined ? undefined : join(dir, CONFIG_FILE);
  const themeFile = dir === undefined ? undefined : join(dir, THEME_FILE);
  const current: Current = {
    text: "",
    settings: { ui: {}, keymap: [], error: null },
    deleteArchivedAfterMs: archivedMs(DEFAULT_DELETE_ARCHIVED_AFTER),
    theme: { css: null },
  };
  states.set(k, current);

  const loadConfig = () => {
    let text = "";
    try {
      text = configFile !== undefined && existsSync(configFile) ? readFileSync(configFile, "utf8") : "";
    } catch (error) {
      return publishSettings({ ...current.settings, error: `${configFile}: ${String(error)}` });
    }
    if (text === current.text && current.settings.error === null) return;
    try {
      const parsed = parseConfig(text);
      current.text = text;
      current.deleteArchivedAfterMs = parsed.deleteArchivedAfterMs;
      publishSettings(parsed.settings);
    } catch (error) {
      publishSettings({ ...current.settings, error: `${configFile}: ${message(error)}` });
    }
  };
  const loadTheme = () => {
    let css: string | null = null;
    try {
      css = themeFile !== undefined && existsSync(themeFile) ? readFileSync(themeFile, "utf8") : null;
    } catch (error) {
      k.log(`cannot read ${themeFile}: ${String(error)}`);
      return;
    }
    if (css !== null && Buffer.byteLength(css) > MAX_THEME_BYTES) {
      k.log(`${themeFile} is over ${MAX_THEME_BYTES} bytes: ignored`);
      return;
    }
    if (css !== current.theme.css) publishTheme({ css });
  };
  const publishSettings = (settings: Settings) => {
    current.settings = settings;
    k.index.setSettings(settings);
  };
  const publishTheme = (theme: Theme) => {
    current.theme = theme;
    k.index.setTheme(theme);
  };

  loadConfig();
  loadTheme();
  if (configFile !== undefined && themeFile !== undefined) {
    // Polled: inotify events of quick successive writes get lost, a stat every interval does not.
    const options = { interval: POLL_MS, persistent: false };
    watchFile(configFile, options, loadConfig);
    watchFile(themeFile, options, loadTheme);
    k.onStop(() => {
      unwatchFile(configFile, loadConfig);
      unwatchFile(themeFile, loadTheme);
    });
  }

  k.methods.define("settings.get", (): Settings => current.settings);
  k.methods.define("settings.set", (raw): Settings => {
    const update = new Params("settings.set", raw);
    let text = current.text;
    try {
      text = writeBack(text, raw as SetSettingsParams, update);
      const parsed = parseConfig(text);
      if (configFile !== undefined) write(configFile, text);
      current.text = text;
      current.deleteArchivedAfterMs = parsed.deleteArchivedAfterMs;
      publishSettings(parsed.settings);
    } catch (error) {
      if (error instanceof RpcFailure) throw error;
      throw new RpcFailure("bad_request", message(error));
    }
    return current.settings;
  });
  k.methods.define("theme.get", (): Theme => current.theme);
  k.methods.define("theme.set", (raw) => {
    const params = new Params("theme.set", raw);
    const css = params.optionalString("css") ?? null;
    if (css !== null && Buffer.byteLength(css) > MAX_THEME_BYTES) {
      throw params.invalid(`the theme is ${Buffer.byteLength(css)} bytes; at most ${MAX_THEME_BYTES} are accepted`);
    }
    if (themeFile !== undefined) write(themeFile, css ?? "");
    publishTheme({ css: css === "" ? null : css });
    return {};
  });
  k.http.route(
    "/theme.css",
    () =>
      new Response(current.settings.ui.theme === "matugen" ? (current.theme.css ?? "") : "", {
        headers: { "content-type": "text/css; charset=utf-8", "cache-control": "no-store" },
      }),
  );
}

/** How long archived threads stay before the daemon deletes them (DMN-395); `undefined`: they stay. */
export function deleteArchivedAfterMs(k: KernelContext): number | undefined {
  const current = states.get(k);
  return current === undefined ? archivedMs(DEFAULT_DELETE_ARCHIVED_AFTER) : current.deleteArchivedAfterMs;
}

/** The settings of a config file's text; throws naming the first wrong key. */
export function parseConfig(text: string): { settings: Settings; deleteArchivedAfterMs: number | undefined } {
  const raw = table(Bun.TOML.parse(text), "the file");
  const ui = uiSettings(table(raw.ui ?? {}, "`ui`"));
  const keymap = keymapEntries(table(raw.keymap ?? {}, "`keymap`"));
  const daemon = table(raw.daemon ?? {}, "`daemon`");
  const after = daemon.delete_archived_after;
  let deleteAfter: string | undefined;
  if (after !== undefined) {
    if (after === 0) deleteAfter = "never";
    else if (typeof after === "string") deleteAfter = normalizedArchived(after);
    else throw new Error('`daemon.delete_archived_after` must be a string like "7d", or 0');
  }
  return {
    settings: {
      ui,
      keymap,
      error: null,
      ...(deleteAfter === undefined ? {} : { daemon: { deleteArchivedAfter: deleteAfter } }),
    },
    deleteArchivedAfterMs: archivedMs(deleteAfter ?? DEFAULT_DELETE_ARCHIVED_AFTER),
  };
}

function uiSettings(raw: Record<string, unknown>): UiSettings {
  const ui: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    const field = UI_KEYS[key];
    if (field === undefined) throw new Error(`unknown key \`ui.${key}\``);
    const values = UI_ENUMS[key];
    if (values !== undefined) {
      if (typeof value !== "string" || !values.includes(value)) {
        throw new Error(`\`ui.${key}\` must be one of ${values.join(", ")}`);
      }
    } else if (key === "font_size") {
      if (typeof value !== "number" || !Number.isInteger(value) || value < FONT_SIZE.min || value > FONT_SIZE.max) {
        throw new Error(`\`ui.font_size\` must be between ${FONT_SIZE.min} and ${FONT_SIZE.max} (px)`);
      }
    } else if (key === "show_xdev_notices") {
      if (typeof value !== "boolean") throw new Error("`ui.show_xdev_notices` must be true or false");
    } else if (key === "recent_threads") {
      const count = typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= RECENT_THREADS_MAX;
      if (!count && value !== "all") {
        throw new Error(`\`ui.recent_threads\` must be at most ${RECENT_THREADS_MAX} or "all"`);
      }
    } else if (key === "fonts") {
      const fonts = table(value, "`ui.fonts`");
      for (const [font, family] of Object.entries(fonts)) {
        if (!(FONT_KEYS as readonly string[]).includes(font)) throw new Error(`unknown key \`ui.fonts.${font}\``);
        if (typeof family !== "string") throw new Error(`\`ui.fonts.${font}\` must be a string`);
      }
    }
    ui[field] = value;
  }
  return ui as UiSettings;
}

function keymapEntries(raw: Record<string, unknown>): KeymapEntry[] {
  const entries: KeymapEntry[] = [];
  const modes: [KeymapMode, string, Record<string, unknown>][] = [];
  for (const [keys, value] of Object.entries(raw)) {
    if (typeof value === "string") {
      entries.push({ mode: "normal", keys, command: value });
      continue;
    }
    const mode = KEYMAP_TABLES[keys];
    if (mode === undefined || typeof value !== "object" || value === null) {
      throw new Error(
        `\`keymap."${keys}"\` must be a command id string, or a table keymap.threads, keymap.view, keymap.insert ` +
          "or keymap.cmdline",
      );
    }
    modes.push([mode, keys, value as Record<string, unknown>]);
  }
  for (const [mode, name, bindings] of modes) {
    for (const [keys, command] of Object.entries(bindings)) {
      if (typeof command !== "string") throw new Error(`\`keymap.${name}."${keys}"\` must be a command id string`);
      entries.push({ mode, keys, command });
    }
  }
  return entries;
}

/** `update` merged into the config file's `text`: only the given values change. */
function writeBack(text: string, update: SetSettingsParams, params: Params): string {
  let out = text;
  const after = update.daemon?.deleteArchivedAfter;
  if (after !== undefined && after !== null) {
    out = setKey(out, "daemon", "delete_archived_after", tomlValue(normalizedArchived(after)));
  }
  const ui = params.optionalObject("ui");
  if (ui !== undefined) {
    const fields = update.ui ?? {};
    for (const [key, field] of Object.entries(UI_KEYS)) {
      const value = fields[field];
      if (value === undefined || value === null || field === "fonts") continue;
      if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") {
        throw params.invalid(`\`ui.${field}\` has a wrong type`);
      }
      out = setKey(out, "ui", key, tomlValue(value));
    }
    for (const font of FONT_KEYS) {
      const family = fields.fonts?.[font];
      if (typeof family === "string") out = setKey(out, "ui.fonts", font, tomlValue(family));
    }
  }
  const keymap: unknown = params.raw("keymap") ?? [];
  if (!Array.isArray(keymap)) throw params.invalid("`keymap` must be a list of `{ mode, keys, command }`");
  for (const binding of keymap as KeymapEntry[]) {
    const valid =
      typeof binding === "object" &&
      binding !== null &&
      typeof binding.keys === "string" &&
      typeof binding.command === "string" &&
      (binding.mode === "normal" || KEYMAP_TABLES[binding.mode] !== undefined);
    if (!valid) throw params.invalid("each `keymap` binding is `{ mode, keys, command }` of a known mode");
    const table = binding.mode === "normal" ? "keymap" : `keymap.${binding.mode}`;
    out = setKey(out, table, binding.keys, tomlValue(binding.command));
  }
  return out;
}

/** `delete_archived_after` as written back (`7d`, `never`); throws on a wrong one (DMN-395). */
function normalizedArchived(text: string): string {
  if (text === "never" || text === "0") return "never";
  const match = /^(\d+)([mhdw])$/.exec(text);
  if (match === null) {
    throw new Error(
      `\`${text}\` is no time to keep archived threads: use a number followed by m, h, d or w (minutes, hours, days, ` +
        "weeks; e.g. 7d), or never",
    );
  }
  const count = Number(match[1]);
  return count === 0 ? "never" : `${count}${match[2]}`;
}

function archivedMs(text: string): number | undefined {
  const match = /^(\d+)([mhdw])$/.exec(text);
  return match === null ? undefined : Number(match[1]) * (ARCHIVED_UNITS[match[2] ?? ""] ?? 0);
}

/** Writes `file`, its folder made first. */
function write(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

function table(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`${what} must be a table`);
  return value as Record<string, unknown>;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
