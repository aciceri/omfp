/**
 * Settings declared in code (DMN-1203): what `ctx.settings` takes — the protocol's `Settings` values without the key
 * bindings, which `ctx.keys.bind` declares — checked where it is declared, and how declarations merge. Shared by the
 * hosts (a declaration is checked before it reaches the kernel) and the kernel (`settings.set`, the effective
 * settings). `ui` and `daemon` are daemon-wide: only the user's init file declares them, and the kernel reads them from
 * the user host (DMN-1205); `agents` is per workspace (DMN-1204).
 */

import type { AgentsSettings, DaemonSettings, UiSettings } from "@omfp/protocol";

/** What `ctx.settings` declares; an absent value leaves the earlier declaration (or the default), `null` the default. */
export interface DeclaredSettings {
  ui?: UiSettings;
  daemon?: DaemonSettings;
  agents?: AgentsSettings;
}

/**
 * How deep child threads nest without `agents.maxDepth` (AGT-384, AGT-411, AGT-420): a thread at a depth below it may
 * start children (`task`, an agent's `threads.create { parentThreadId }`); deeper ones are `limit_reached`.
 */
export const DEFAULT_MAX_DEPTH = 2;
/** The deepest `agents.maxDepth` accepted. */
export const MAX_DEPTH_LIMIT = 8;
/** How long archived threads stay without `daemon.deleteArchivedAfter` (DMN-395). */
export const DEFAULT_DELETE_ARCHIVED_AFTER = "7d";

/** Accepted `ui.fontSize` values in px. */
const FONT_SIZE = { min: 10, max: 28 };
/** Largest `ui.recentThreads` count. */
const RECENT_THREADS_MAX = 100;
const FONT_KEYS = ["prose", "ui", "code"] as const;
const ARCHIVED_UNITS: Record<string, number> = { m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 };

/** The values each enum key of `ui` takes. */
const UI_ENUMS: Partial<Record<keyof UiSettings, readonly string[]>> = {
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
  liveVoice: [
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
const UI_KEYS: readonly (keyof UiSettings)[] = [
  "density",
  "fontSize",
  "motion",
  "notifications",
  "theme",
  "showXdevNotices",
  "skin",
  "recentThreads",
  "liveVoice",
  "fonts",
];

/**
 * `value` checked as settings: a plain copy, `daemon.deleteArchivedAfter` normalized (`7d`, `never`). Throws a
 * `TypeError` naming the first wrong key; key bindings are `ctx.keys.bind`'s.
 */
export function checkSettings(value: unknown): DeclaredSettings {
  const raw = table(value, "the settings");
  const settings: DeclaredSettings = {};
  for (const [key, part] of Object.entries(raw)) {
    if (part === undefined) continue;
    if (key === "ui") settings.ui = checkUi(part);
    else if (key === "daemon") settings.daemon = checkDaemon(part);
    else if (key === "agents") settings.agents = checkAgents(part);
    else if (key === "keymap") throw new TypeError("`keymap` is no setting: bind keys with ctx.keys.bind");
    else throw new TypeError(`unknown key \`${key}\`: settings are \`ui\`, \`daemon\` and \`agents\``);
  }
  return settings;
}

/** `patch` over `base`: its absent values keep `base`'s, its `null` ones remove them; `ui.fonts` merges by font. */
export function mergeSettings(base: DeclaredSettings, patch: DeclaredSettings): DeclaredSettings {
  const ui = merged(base.ui, patch.ui);
  if (ui !== undefined && patch.ui?.fonts != null) {
    const fonts = merged(base.ui?.fonts ?? undefined, patch.ui.fonts);
    if (fonts === undefined) delete ui.fonts;
    else ui.fonts = fonts;
  }
  const daemon = merged(base.daemon, patch.daemon);
  const agents = merged(base.agents, patch.agents);
  return {
    ...(ui === undefined ? {} : { ui }),
    ...(daemon === undefined ? {} : { daemon }),
    ...(agents === undefined ? {} : { agents }),
  };
}

/** Milliseconds of a normalized `deleteArchivedAfter` (`7d`); `undefined` for `never`: archived threads stay. */
export function archivedMs(text: string): number | undefined {
  const match = /^(\d+)([mhdw])$/.exec(text);
  return match === null ? undefined : Number(match[1]) * (ARCHIVED_UNITS[match[2] ?? ""] ?? 0);
}

/** `patch`'s values over a copy of `base`; `undefined` when both are absent or the result is empty. */
function merged<T extends object>(base: T | undefined, patch: T | null | undefined): T | undefined {
  if (patch == null) return base;
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (value === null) delete out[key];
    else out[key] = value;
  }
  return Object.keys(out).length === 0 ? undefined : (out as T);
}

function checkUi(value: unknown): UiSettings {
  const ui: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(table(value, "`ui`"))) {
    if (!(UI_KEYS as readonly string[]).includes(key)) throw new TypeError(`unknown key \`ui.${key}\``);
    if (field === undefined) continue;
    if (field === null) {
      ui[key] = null;
      continue;
    }
    const values = UI_ENUMS[key as keyof UiSettings];
    if (values !== undefined) {
      if (typeof field !== "string" || !values.includes(field)) {
        throw new TypeError(`\`ui.${key}\` must be one of ${values.join(", ")}`);
      }
    } else if (key === "fontSize") {
      if (typeof field !== "number" || !Number.isInteger(field) || field < FONT_SIZE.min || field > FONT_SIZE.max) {
        throw new TypeError(`\`ui.fontSize\` must be between ${FONT_SIZE.min} and ${FONT_SIZE.max} (px)`);
      }
    } else if (key === "showXdevNotices") {
      if (typeof field !== "boolean") throw new TypeError("`ui.showXdevNotices` must be true or false");
    } else if (key === "recentThreads") {
      const count = typeof field === "number" && Number.isInteger(field) && field >= 0 && field <= RECENT_THREADS_MAX;
      if (!count && field !== "all") {
        throw new TypeError(`\`ui.recentThreads\` must be at most ${RECENT_THREADS_MAX} or "all"`);
      }
    } else if (key === "fonts") {
      const fonts: Record<string, string | null> = {};
      for (const [font, family] of Object.entries(table(field, "`ui.fonts`"))) {
        if (!(FONT_KEYS as readonly string[]).includes(font)) throw new TypeError(`unknown key \`ui.fonts.${font}\``);
        if (family === undefined) continue;
        if (family !== null && typeof family !== "string") throw new TypeError(`\`ui.fonts.${font}\` must be a string`);
        fonts[font] = family;
      }
      ui[key] = fonts;
      continue;
    }
    ui[key] = field;
  }
  return ui as UiSettings;
}

function checkDaemon(value: unknown): DaemonSettings {
  const daemon: DaemonSettings = {};
  for (const [key, field] of Object.entries(table(value, "`daemon`"))) {
    if (key !== "deleteArchivedAfter") throw new TypeError(`unknown key \`daemon.${key}\``);
    if (field === undefined) continue;
    if (field !== null && typeof field !== "string") {
      throw new TypeError('`daemon.deleteArchivedAfter` must be a string like "7d", or "never"');
    }
    daemon.deleteArchivedAfter = field === null ? null : normalizedArchived(field);
  }
  return daemon;
}

function checkAgents(value: unknown): AgentsSettings {
  const agents: AgentsSettings = {};
  for (const [key, field] of Object.entries(table(value, "`agents`"))) {
    if (key !== "maxDepth" && key !== "codemode") throw new TypeError(`unknown key \`agents.${key}\``);
    if (field === undefined) continue;
    if (key === "codemode") {
      if (field !== null && typeof field !== "boolean") throw new TypeError("`agents.codemode` must be true or false");
      agents.codemode = field;
      continue;
    }
    const depth = typeof field === "number" && Number.isInteger(field) && field >= 1 && field <= MAX_DEPTH_LIMIT;
    if (field !== null && !depth)
      throw new TypeError(`\`agents.maxDepth\` must be a whole number from 1 to ${MAX_DEPTH_LIMIT}`);
    agents.maxDepth = field as number | null;
  }
  return agents;
}

/** `deleteArchivedAfter` normalized (`7d`, `never`); throws on a wrong one (DMN-395). */
function normalizedArchived(text: string): string {
  if (text === "never" || text === "0") return "never";
  const match = /^(\d+)([mhdw])$/.exec(text);
  if (match === null) {
    throw new TypeError(
      `\`${text}\` is no time to keep archived threads: use a number followed by m, h, d or w (minutes, hours, days, ` +
        "weeks; e.g. 7d), or never",
    );
  }
  const count = Number(match[1]);
  return count === 0 ? "never" : `${count}${match[2]}`;
}

function table(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError(`${what} must be an object`);
  }
  return value as Record<string, unknown>;
}
