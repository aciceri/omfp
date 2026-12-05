/**
 * Settings declared in code (DMN-1203): what `ctx.settings` takes — the protocol's `Settings` values without the key
 * bindings, which `ctx.keys.bind` declares — checked where it is declared, and how declarations merge. Shared by the
 * hosts (a declaration is checked before it reaches the kernel) and the kernel (`settings.set`, the effective
 * settings). `ui`, `daemon`, `threads` and `telemetry` are daemon-wide: only the user's init file declares them, and
 * the kernel reads them from the user host (DMN-1272, DMN-1261); `agents` is per workspace (DMN-1204), its `model` and
 * `thinkingLevel` stored with each new thread rather than read when a host starts (DMN-1362). `telemetry`
 * never reaches the windows: its headers may hold credentials.
 */

import type {
  AgentCompactionSettings,
  AgentJobsSettings,
  AgentQueueMode,
  AgentQueueSettings,
  AgentRetrySettings,
  AgentSubagentsSettings,
  AgentsSettings,
  DaemonSettings,
  DesktopSettings,
  ThreadsSettings,
  UiSettings,
} from "@omfp/protocol";
import type { ThreadInit } from "../contracts.ts";
import { checkTelemetry, type TelemetrySettings } from "../telemetry/config.ts";

/** What `ctx.settings` declares; an absent value leaves the earlier declaration (or the default), `null` the default. */
export interface DeclaredSettings {
  ui?: UiSettings;
  daemon?: DaemonSettings;
  agents?: AgentsSettings;
  threads?: ThreadsSettings;
  telemetry?: TelemetrySettings;
}

/** `agents.compaction`, `agents.retry`, `agents.jobs` or `agents.subagents` as checked: the keys of any. */
type Knobs = AgentCompactionSettings & AgentRetrySettings & AgentJobsSettings & AgentSubagentsSettings;

/**
 * What `ctx.settings` takes: `DeclaredSettings`, where `agents.compaction` and `agents.retry` may also be `true` or
 * `false`, short for `{ enabled }` (AGT-434, AGT-435), and `telemetry` `null`, which turns it off.
 */
export type SettingsDeclaration = Omit<DeclaredSettings, "agents" | "telemetry"> & {
  telemetry?: TelemetrySettings | null;
  agents?: Omit<AgentsSettings, "compaction" | "retry"> & {
    compaction?: boolean | AgentCompactionSettings | null;
    retry?: boolean | AgentRetrySettings | null;
  };
};

/**
 * How deep child threads nest without `agents.maxDepth` (AGT-384, AGT-411, AGT-420): a thread at a depth below it may
 * start children (`task`, an agent's `threads.create { parentThreadId }`); deeper ones are `limit_reached`.
 */
export const DEFAULT_MAX_DEPTH = 2;
/** The deepest `agents.maxDepth` accepted. */
export const MAX_DEPTH_LIMIT = 8;
/** How long archived threads stay without `daemon.deleteArchivedAfter` (DMN-1061). */
export const DEFAULT_DELETE_ARCHIVED_AFTER = "7d";
/** How long a hung-up terminal's process group may take to end without `daemon.terminalHangUpGraceMs` (TRM-200). */
export const DEFAULT_TERMINAL_HANG_UP_GRACE_MS = 2_000;
/** Resumes after crashes of one thread's host allowed within the window, without `threads.autoResumeCrashLimit`. */
export const DEFAULT_AUTO_RESUME_CRASH_LIMIT = 3;
/** That window in minutes, without `threads.autoResumeCrashWindowMinutes`. */
export const DEFAULT_AUTO_RESUME_CRASH_WINDOW_MINUTES = 10;

/** Accepted `ui.fontSize` values in px. */
const FONT_SIZE = { min: 10, max: 28 };
/** Largest `ui.recentThreads` count. */
const RECENT_THREADS_MAX = 100;
const FONT_KEYS = ["prose", "ui", "code"] as const;
/** Accepted `ui.desktop.popupWait` values in seconds. */
const POPUP_WAIT = { min: 1, max: 300 };
const DESKTOP_PERMISSION_KEYS = ["pagePermissions", "webPermissions"] as const;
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
  "fonts",
  "desktop",
];
/** The keys of `ui` that are tables, merged key by key. */
const UI_TABLES = ["fonts", "desktop"] as const;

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
    else if (key === "threads") settings.threads = checkThreads(part);
    // `telemetry: null` turns it off: no endpoint.
    else if (key === "telemetry") settings.telemetry = part === null ? { endpoint: null } : checkTelemetry(part);
    else if (key === "keymap") throw new TypeError("`keymap` is no setting: bind keys with ctx.keys.bind");
    else {
      throw new TypeError(
        `unknown key \`${key}\`: settings are \`ui\`, \`daemon\`, \`agents\`, \`threads\` and \`telemetry\``,
      );
    }
  }
  return settings;
}

/**
 * `patch` over `base`: its absent values keep `base`'s, its `null` ones remove them; `ui.fonts`, `ui.desktop` and the
 * tables of `agents` (`compaction`, `retry`, `jobs`, `subagents`, `queue`) merge by key.
 */
export function mergeSettings(base: DeclaredSettings, patch: DeclaredSettings): DeclaredSettings {
  const ui = merged(base.ui, patch.ui);
  for (const key of UI_TABLES) {
    const part = patch.ui?.[key];
    if (ui === undefined || part == null) continue;
    const table = merged<object>(base.ui?.[key] ?? undefined, part);
    if (table === undefined) delete ui[key];
    else Object.assign(ui, { [key]: table });
  }
  const daemon = merged(base.daemon, patch.daemon);
  const agents = merged(base.agents, patch.agents);
  const threads = merged(base.threads, patch.threads);
  const telemetry = merged(base.telemetry, patch.telemetry);
  for (const key of ["compaction", "retry", "jobs", "subagents"] as const) {
    const patched = patch.agents?.[key] as Knobs | null | undefined;
    if (agents === undefined || patched == null) continue;
    const knobs = merged<Knobs>((base.agents?.[key] ?? undefined) as Knobs | undefined, patched);
    if (knobs === undefined) delete agents[key];
    else agents[key] = knobs;
  }
  const queue = patch.agents?.queue;
  if (agents !== undefined && queue != null) {
    const modes = merged<AgentQueueSettings>(base.agents?.queue ?? undefined, queue);
    if (modes === undefined) delete agents.queue;
    else agents.queue = modes;
  }
  return {
    ...(ui === undefined ? {} : { ui }),
    ...(daemon === undefined ? {} : { daemon }),
    ...(agents === undefined ? {} : { agents }),
    ...(threads === undefined ? {} : { threads }),
    ...(telemetry === undefined ? {} : { telemetry }),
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
    } else if (key === "desktop") {
      ui[key] = checkDesktop(field);
      continue;
    }
    ui[key] = field;
  }
  return ui as UiSettings;
}

/** `ui.desktop` (UI-1100): each value of its type, `null` for the default. */
function checkDesktop(value: unknown): DesktopSettings {
  const desktop: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(table(value, "`ui.desktop`"))) {
    if (!["downloads", "popupWait", ...DESKTOP_PERMISSION_KEYS].includes(key)) {
      throw new TypeError(`unknown key \`ui.desktop.${key}\``);
    }
    if (field === undefined) continue;
    if (field === null) {
      desktop[key] = null;
    } else if (key === "downloads") {
      if (typeof field !== "string" || !(field.startsWith("/") || field.startsWith("~/"))) {
        throw new TypeError("`ui.desktop.downloads` must be an absolute path or one starting with ~/");
      }
      desktop[key] = field;
    } else if (key === "popupWait") {
      const seconds =
        typeof field === "number" && Number.isInteger(field) && field >= POPUP_WAIT.min && field <= POPUP_WAIT.max;
      if (!seconds) {
        throw new TypeError(
          `\`ui.desktop.popupWait\` must be a whole number of seconds from ${POPUP_WAIT.min} to ${POPUP_WAIT.max}`,
        );
      }
      desktop[key] = field;
    } else {
      const names =
        Array.isArray(field) && field.every((name) => typeof name === "string" && /^[A-Za-z-]+$/.test(name));
      if (!names) throw new TypeError(`\`ui.desktop.${key}\` must be a list of permission names`);
      if (field.includes("media")) {
        throw new TypeError(`\`ui.desktop.${key}\`: name the media \`microphone\` or \`camera\`, not \`media\``);
      }
      desktop[key] = [...field];
    }
  }
  return desktop as DesktopSettings;
}

/**
 * `daemon` (PRT-231, TRM-200): `deleteArchivedAfter` normalized (`7d`, `never`), `terminalHangUpGraceMs` a whole
 * number from 0; each `null` restores the default.
 */
function checkDaemon(value: unknown): DaemonSettings {
  const daemon: DaemonSettings = {};
  for (const [key, field] of Object.entries(table(value, "`daemon`"))) {
    if (key !== "deleteArchivedAfter" && key !== "terminalHangUpGraceMs") {
      throw new TypeError(`unknown key \`daemon.${key}\``);
    }
    if (field === undefined) continue;
    if (key === "terminalHangUpGraceMs") {
      const whole = typeof field === "number" && Number.isSafeInteger(field) && field >= 0;
      if (field !== null && !whole) throw new TypeError("`daemon.terminalHangUpGraceMs` must be a whole number from 0");
      daemon.terminalHangUpGraceMs = field as number | null;
      continue;
    }
    if (field !== null && typeof field !== "string") {
      throw new TypeError('`daemon.deleteArchivedAfter` must be a string like "7d", or "never"');
    }
    daemon.deleteArchivedAfter = field === null ? null : normalizedArchived(field);
  }
  return daemon;
}

/**
 * `threads` (DMN-1228, DMN-1229): `autoResume` true or false, `autoResumeCrashLimit` a whole number from 0,
 * `autoResumeCrashWindowMinutes` one from 1, `prewarm` 0 or 1 (DMN-1447); `null` restores the default.
 */
function checkThreads(value: unknown): ThreadsSettings {
  const threads: Record<string, boolean | number | null> = {};
  for (const [key, field] of Object.entries(table(value, "`threads`"))) {
    if (field === undefined) continue;
    if (key === "autoResume") {
      if (field !== null && typeof field !== "boolean")
        throw new TypeError("`threads.autoResume` must be true or false");
    } else if (key === "autoResumeCrashLimit" || key === "autoResumeCrashWindowMinutes") {
      const least = key === "autoResumeCrashLimit" ? 0 : 1;
      const whole = typeof field === "number" && Number.isSafeInteger(field) && field >= least;
      if (field !== null && !whole) throw new TypeError(`\`threads.${key}\` must be a whole number from ${least}`);
    } else if (key === "prewarm") {
      if (field !== null && field !== 0 && field !== 1) throw new TypeError("`threads.prewarm` must be 0 or 1");
    } else {
      throw new TypeError(
        `unknown key \`threads.${key}\`: it takes autoResume, autoResumeCrashLimit, autoResumeCrashWindowMinutes, prewarm`,
      );
    }
    threads[key] = field as boolean | number | null;
  }
  // Each key was checked above.
  return threads as ThreadsSettings;
}

/**
 * The knobs of `agents.compaction` and `agents.retry` (AGT-434, AGT-435): pi's own, by the key omfp declares them; of
 * `agents.jobs` (AGT-461, AGT-462) and `agents.subagents` (AGT-467): omfp's.
 */
const KNOBS = {
  compaction: ["reserveTokens", "keepRecentTokens"],
  retry: ["maxRetries", "baseDelayMs", "maxDelayMs"],
  jobs: ["readyTimeoutSeconds", "notifyMaxLines", "notifyWindowSeconds", "patternTimeoutMs"],
  subagents: ["budgetNoticePercent", "budgetStopPercent"],
} as const;

/** The knob tables that also take `enabled`, and `true` or `false` for `{ enabled }`. */
const SWITCHED: readonly string[] = ["compaction", "retry"];

/**
 * pi's thinking levels, which `agents.thinkingLevel` takes (DMN-1362); the same as `pi/features/models.ts`'s, kept here
 * so the plugin hosts do not load pi.
 */
const THINKING_LEVELS: readonly string[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/** The queues of `agents.queue` (DMN-1361) and the modes each takes. */
const QUEUES = ["steering", "followUp"] as const;
const QUEUE_MODES: readonly string[] = ["all", "one-at-a-time"];

/** The keys of `agents` that are no knob table. */
const AGENT_KEYS: readonly string[] = ["maxDepth", "codemode", "queue", "model", "thinkingLevel"];

function checkAgents(value: unknown): AgentsSettings {
  const agents: AgentsSettings = {};
  for (const [key, field] of Object.entries(table(value, "`agents`"))) {
    if (!AGENT_KEYS.includes(key) && !Object.hasOwn(KNOBS, key)) {
      throw new TypeError(`unknown key \`agents.${key}\``);
    }
    if (field === undefined) continue;
    if (key === "model") {
      agents.model = field === null ? null : checkModel(field);
      continue;
    }
    if (key === "thinkingLevel") {
      if (field !== null && !(typeof field === "string" && THINKING_LEVELS.includes(field))) {
        throw new TypeError(`\`agents.thinkingLevel\` must be one of ${THINKING_LEVELS.join(", ")}`);
      }
      agents.thinkingLevel = field as string | null;
      continue;
    }
    if (key === "queue") {
      agents.queue = field === null ? null : checkQueue(field);
      continue;
    }
    if (key === "codemode") {
      if (field !== null && typeof field !== "boolean") throw new TypeError("`agents.codemode` must be true or false");
      agents.codemode = field;
      continue;
    }
    if (key !== "maxDepth") {
      agents[key as keyof typeof KNOBS] = field === null ? null : checkKnobs(key as keyof typeof KNOBS, field);
      continue;
    }
    const depth = typeof field === "number" && Number.isInteger(field) && field >= 1 && field <= MAX_DEPTH_LIMIT;
    if (field !== null && !depth)
      throw new TypeError(`\`agents.maxDepth\` must be a whole number from 1 to ${MAX_DEPTH_LIMIT}`);
    agents.maxDepth = field as number | null;
  }
  return agents;
}

/** `agents.model` (DMN-1362): `<provider>/<id>`, both parts non-empty; whether pi knows it is checked when used. */
function checkModel(value: unknown): string {
  const slash = typeof value === "string" ? value.indexOf("/") : -1;
  if (typeof value !== "string" || slash <= 0 || slash === value.length - 1) {
    throw new TypeError('`agents.model` must be "<provider>/<id>", e.g. "anthropic/claude-opus-5-5"');
  }
  return value;
}

/** `agents.queue`: an object of `steering` and `followUp`, each `all`, `one-at-a-time` or `null` (the default). */
function checkQueue(value: unknown): AgentQueueSettings {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError("`agents.queue` must be an object");
  }
  const queue: AgentQueueSettings = {};
  for (const [key, field] of Object.entries(value)) {
    if (field === undefined) continue;
    if (!(QUEUES as readonly string[]).includes(key)) {
      throw new TypeError(`unknown key \`agents.queue.${key}\`: it takes ${QUEUES.join(", ")}`);
    }
    if (field !== null && !(typeof field === "string" && QUEUE_MODES.includes(field))) {
      throw new TypeError(`\`agents.queue.${key}\` must be \`all\` or \`one-at-a-time\``);
    }
    queue[key as (typeof QUEUES)[number]] = field as AgentQueueMode | null;
  }
  return queue;
}

/**
 * A knob table: an object of its knobs (and `enabled`, for `compaction` and `retry`, which also take `true`/`false`
 * for `{ enabled }`).
 */
function checkKnobs(key: keyof typeof KNOBS, value: unknown): Knobs {
  const switched = SWITCHED.includes(key);
  if (switched && typeof value === "boolean") return { enabled: value };
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError(`\`agents.${key}\` must be ${switched ? "true, false or " : ""}an object`);
  }
  const out: Record<string, number | boolean | null> = {};
  for (const [knob, field] of Object.entries(value)) {
    if (field === undefined) continue;
    if (switched && knob === "enabled") {
      if (field !== null && typeof field !== "boolean") {
        throw new TypeError(`\`agents.${key}.enabled\` must be true or false`);
      }
    } else if ((KNOBS[key] as readonly string[]).includes(knob)) {
      const whole = typeof field === "number" && Number.isSafeInteger(field) && field >= 0;
      if (field !== null && !whole) throw new TypeError(`\`agents.${key}.${knob}\` must be a whole number from 0`);
    } else {
      const keys = [...(switched ? ["enabled"] : []), ...KNOBS[key]].join(", ");
      throw new TypeError(`unknown key \`agents.${key}.${knob}\`: it takes ${keys}`);
    }
    out[knob] = field as number | boolean | null;
  }
  // Each key was checked against its kind above.
  return out as Knobs;
}

/**
 * What a thread's host takes from its workspace's `agents` when it starts (AGT-411, AGT-412, AGT-434, AGT-435,
 * DMN-1361): the depth limit, `codemode`, pi's automatic compaction and retries, on unless `enabled` is `false`, with
 * the knobs set (pi's defaults for the others), and how pi delivers queued messages: steers all at once, follow-ups
 * one at a time, unless declared otherwise (AGT-506). A change restarts the workspace's idle threads
 * (`features/settings.ts`).
 */
export function hostSettings(
  agents: AgentsSettings | undefined,
): Pick<ThreadInit, "maxDepth" | "codemode" | "compaction" | "retry" | "queue"> {
  return {
    maxDepth: agents?.maxDepth ?? DEFAULT_MAX_DEPTH,
    codemode: agents?.codemode ?? true,
    compaction: { ...withoutNulls(agents?.compaction), enabled: agents?.compaction?.enabled ?? true },
    retry: { ...withoutNulls(agents?.retry), enabled: agents?.retry?.enabled ?? true },
    queue: {
      steering: agents?.queue?.steering ?? "all",
      followUp: agents?.queue?.followUp ?? "one-at-a-time",
    },
  };
}

function withoutNulls<T extends object>(value: T | null | undefined): { [K in keyof T]?: Exclude<T[K], null> } {
  return Object.fromEntries(Object.entries(value ?? {}).filter(([, field]) => field != null)) as {
    [K in keyof T]?: Exclude<T[K], null>;
  };
}

/** `deleteArchivedAfter` normalized (`7d`, `never`); throws on a wrong one (DMN-1061). */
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
