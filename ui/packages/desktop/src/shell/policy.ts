/**
 * What the desktop window decides, without Electron: the URLs it opens (UI-214, UI-1701, PRT-002), where its page may go
 * (DMN-182), new windows, downloads (UI-791), permissions, its settings (UI-1100), the page zoom
 * (UI-283), the page saying why the local daemon did not start, and the windows' titles (UI-1231).
 */

import { existsSync } from "node:fs";
import { join, parse, resolve } from "node:path";
import type { DesktopSettings } from "@omfp/protocol";

/** What a window opens on: a thread and its view (UI-214), or a standalone workspace view (UI-1701). */
export type Launch =
  | {
      standalone?: undefined;
      /** Whether a new window follows a link to the normal app's root. */
      root?: true;
      thread?: string | undefined;
      workspace?: string | undefined;
      view?: string | undefined;
      prompt?: string | undefined;
      /** The modus the window opens in (UI-1884). */
      modus?: string | undefined;
    }
  | { standalone: true; workspace: string; view: string };

/** The base URL of `--connect`: `http(s)://host[:port][/path]/`; a URL without a scheme is `http://`. */
export function connectBase(connect: string): string {
  let url: URL;
  try {
    url = new URL(connect.includes("://") ? connect : `http://${connect}`);
  } catch {
    throw new Error(`--connect: invalid URL \`${connect}\``);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`--connect: the daemon's UI is an http:// or https:// URL, not \`${connect}\``);
  }
  url.hash = "";
  url.search = "";
  if (!url.pathname.endsWith("/")) url.pathname = `${url.pathname}/`;
  return url.href;
}

/** The suffix of the web app's own `<title>` (UI-1230), which the window's suffix replaces. */
const PAGE_SUFFIX = " — omfp";
/** The longest page part of a window title, in characters: the whole title stays under the daemon's 200 (PRT-460). */
const PAGE_PART_MAX = 120;

/**
 * The title of the `number`th window of the process (UI-1231), from 1, showing a page titled `page`: what the page
 * shows (its title without the web app's ` — omfp`, on one line, clipped), then ` — omfp · <n>`; `omfp · <n>` alone
 * when the page shows nothing. The suffix tells the windows apart, so that scripts find a daemon's window among the
 * window manager's by process id and title (PRT-460). On Wayland the `app_id` is the process's
 * (`app.setDesktopName`), the same for every window.
 */
export function windowTitle(number: number, page = ""): string {
  let part = ` ${page.replace(/\s+/g, " ").trim()}`;
  if (part.endsWith(PAGE_SUFFIX)) part = part.slice(0, -PAGE_SUFFIX.length);
  part = part.trim();
  if (part === "omfp") part = "";
  if (part.length > PAGE_PART_MAX) part = `${part.slice(0, PAGE_PART_MAX - 1)}…`;
  return part === "" ? `omfp · ${number}` : `${part}${PAGE_SUFFIX} · ${number}`;
}

/** A fragment value percent-encoded as `encodeURIComponent` does, and `!'()*` too. */
export function fragmentValue(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
}

/**
 * The URL a window opens: the token in the fragment (never sent to the server, PRT-002), `local=1` when the window runs
 * on the daemon's machine (live voice, S-09), and what it opens on (UI-214, UI-218).
 */
export function windowUrl(base: string, token: string | undefined, local: boolean, launch: Launch): string {
  const parameters: string[] = [];
  if (token !== undefined) parameters.push(`token=${token}`);
  if (local) parameters.push("local=1");
  const url = new URL(base);
  if (launch.standalone) {
    // Like /api/ws, the renderer's /app route is rooted at the origin, even for a nonroot --connect entry URL.
    url.pathname = `/app/${encodeURIComponent(launch.workspace)}/${encodeURIComponent(launch.view)}`;
    url.search = "?standalone=1";
  } else {
    if (launch.root === true) {
      url.pathname = "/";
      url.search = "";
    }
    for (const key of ["thread", "workspace", "view", "prompt", "modus"] as const) {
      const value = launch[key];
      if (value !== undefined) parameters.push(`${key}=${fragmentValue(value)}`);
    }
  }
  url.hash = parameters.join("&");
  return url.href;
}

/**
 * The line `omfp desktop` prints for a browser: the URL with the token only to a terminal; to
 * anything else the URL without it and where the token is.
 */
export function browserLine(
  base: string,
  token: string | undefined,
  tokenFile: string | undefined,
  terminal: boolean,
): string {
  if (terminal || token === undefined) return `omfp desktop: ${windowUrl(base, token, false, {})}`;
  return `omfp desktop: ${base} (add #token=<token>${tokenFile === undefined ? "" : ` from ${tokenFile}`})`;
}

/** `text` (a URL, an error naming it) with the owner's `token` in it replaced: for what the shell writes to its log. */
export function redacted(text: string, token: string | undefined): string {
  return token === undefined || token === "" ? text : text.replaceAll(token, "<token>");
}

/**
 * The line the shell logs when the system cannot open `url` (UI-1728): the URL without its fragment, where the owner's
 * token travels, in the error's own words too.
 */
export function cannotOpen(url: string, error: unknown): string {
  const shown = url.replace(/#.*$/s, "#<not logged>");
  return `omfp desktop: cannot open ${shown}: ${String(error).replaceAll(url, shown)}`;
}

/** What the window does with a navigation (DMN-182). */
export type Navigation = "allow" | "external" | "deny";

/** Sorts a navigation of a window on the daemon at `origin`: the daemon's pages and origin-less documents load. */
export function navigation(url: string, origin: string): Navigation {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return "deny";
  }
  switch (parsed.protocol) {
    case "http:":
    case "https:":
      return parsed.origin === origin ? "allow" : "external";
    case "mailto:":
      return "external";
    case "about:":
    case "blob:":
    case "data:":
      return "allow";
    default:
      return "deny";
  }
}

/** Whether a page in a widget's view may go to `url`: web pages off the daemon only (UI-671). */
export function guestNavigation(url: string, origin: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol === "about:" || parsed.protocol === "blob:" || parsed.protocol === "data:") return true;
  return (parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.origin !== origin;
}

/** The thread a new-window request of the daemon's own page names (`#thread=<id>`). */
export function linkedThread(url: string, origin: string): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  if (parsed.origin !== origin) return undefined;
  const thread = new URLSearchParams(parsed.hash.slice(1)).get("thread")?.trim();
  return thread === "" ? undefined : thread;
}

/** Whether the window saves a download of `url` (UI-791): a file its daemon page made itself (`blob:` of `origin`). */
export function savesDownload(url: string, origin: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "blob:" && parsed.origin === origin;
  } catch {
    return false;
  }
}

/** Where a download named `name` goes in `directory`: the name, else `name (1).ext`, `name (2).ext`, … (UI-791). */
export function numberedPath(directory: string, name: string, exists: (path: string) => boolean = existsSync): string {
  const { name: stem, ext } = parse(name.replace(/[/\\]/g, "_") || "download");
  let path = join(directory, `${stem}${ext}`);
  for (let n = 1; exists(path); n += 1) path = join(directory, `${stem} (${n})${ext}`);
  return path;
}

/**
 * The folder downloads go to (UI-791, UI-1100): `ui.desktop.downloads` (`~/` in `home`), else the system's (`system`,
 * Electron's), else `~/Downloads` where the system names none (the XDG lookup answers the home itself then).
 */
export function downloadsFolder(setting: string | undefined, home: string, system: string): string {
  if (setting !== undefined) return setting.startsWith("~/") ? join(home, setting.slice(2)) : setting;
  return resolve(system) === resolve(home) ? join(home, "Downloads") : system;
}

/** The desktop's settings (UI-1100) with their defaults in place. */
export interface DesktopConfig {
  /** `ui.desktop.downloads`; `undefined`: the system's folder ({@link downloadsFolder}). */
  downloads: string | undefined;
  pagePermissions: readonly string[];
  webPermissions: readonly string[] | undefined;
  popupWaitMs: number;
}

export const DEFAULT_DESKTOP: DesktopConfig = {
  downloads: undefined,
  // The UI's notifications, the microphone for live voice, the clipboard (TRM-109: the terminal's paste).
  pagePermissions: ["notifications", "microphone", "clipboard-read", "clipboard-sanitized-write"],
  webPermissions: undefined,
  popupWaitMs: 10_000,
};

/** `ui.desktop` of the daemon's settings over {@link DEFAULT_DESKTOP}. */
export function desktopConfig(settings: DesktopSettings | null | undefined): DesktopConfig {
  return {
    downloads: settings?.downloads ?? DEFAULT_DESKTOP.downloads,
    pagePermissions: settings?.pagePermissions ?? DEFAULT_DESKTOP.pagePermissions,
    webPermissions: settings?.webPermissions ?? undefined,
    popupWaitMs: settings?.popupWait == null ? DEFAULT_DESKTOP.popupWaitMs : settings.popupWait * 1_000,
  };
}

const GUEST_PERMISSIONS: readonly string[] = ["clipboard-sanitized-write"];
const WEBVIEW_PERMISSIONS: readonly string[] = [...GUEST_PERMISSIONS, "fullscreen"];

/**
 * An explicit list replaces the defaults (UI-1100). Only a composited `<webview>` can fill its embedder
 * without extra sizing logic (UI-1612). Electron asks for `fullscreen` even after Chromium checks user
 * activation; `automatic-fullscreen` stays opt-in.
 */
export function guestPermissionList(config: DesktopConfig | undefined, composited: boolean): readonly string[] {
  return config?.webPermissions ?? (composited ? WEBVIEW_PERMISSIONS : GUEST_PERMISSIONS);
}

/** The names of {@link DesktopConfig}'s permission lists for Electron's `media` types. */
const MEDIA_PERMISSIONS: Readonly<Record<string, string>> = { audio: "microphone", video: "camera" };

/**
 * Whether `allowed` (Electron's permission names, `microphone` and `camera` for its `media`) has `permission`: a media
 * request only when it has each type asked for, one naming none when it has either.
 */
export function allows(
  allowed: readonly string[],
  permission: string,
  mediaTypes: readonly string[] | undefined,
): boolean {
  if (permission !== "media") return allowed.includes(permission);
  const names = (mediaTypes ?? []).map((type) => MEDIA_PERMISSIONS[type]);
  if (names.length === 0) return Object.values(MEDIA_PERMISSIONS).some((name) => allowed.includes(name));
  return names.every((name) => name !== undefined && allowed.includes(name));
}

/**
 * Whether a permission request of omfp's own page is granted (DMN-182): only to the daemon's own top-level page
 * (`requester` is its origin), only those `allowed` ({@link allows}).
 */
export function grants(
  permission: string,
  requester: string,
  origin: string,
  mediaTypes: readonly string[] | undefined,
  allowed: readonly string[],
): boolean {
  return requester === origin && allows(allowed, permission, mediaTypes);
}

/** A zoom command (UI-283). */
export type Zoom = "in" | "out" | "reset";

/** The page zoom levels, the browsers' steps from 50 % to 300 %. */
const ZOOM_LEVELS = [0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3];

/** The page zoom after `zoom` at `current`: the next level up or down, the ends staying, or 100 %. */
export function zoomed(current: number, zoom: Zoom): number {
  const same = 1e-6;
  if (zoom === "reset") return 1;
  if (zoom === "in") return ZOOM_LEVELS.find((level) => level > current + same) ?? current;
  return ZOOM_LEVELS.findLast((level) => level < current - same) ?? current;
}

/** The start-failure page: what failed, where the daemon's log is, its last lines, what usually fixes it. */
export function startFailurePage(error: string, log: string, tail: string): string {
  const escaped = (text: string) =>
    text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
  return (
    '<!doctype html><html><head><meta charset="utf-8"><title>omfp could not start</title>' +
    "<style>:root{color-scheme:light dark;font-family:system-ui,sans-serif}body{max-width:46rem;margin:3rem auto;" +
    "padding:0 1.5rem;line-height:1.5}pre{white-space:pre-wrap;word-break:break-word;padding:1rem;" +
    "border:1px solid #8884;border-radius:6px;font-size:.85rem}code{word-break:break-all}</style></head><body>" +
    `<h1>omfp could not start its daemon</h1><p>${escaped(error)}</p>` +
    `<p>Its log is <code>${escaped(log)}</code>; its last lines:</p><pre>${escaped(tail)}</pre>` +
    "<p>Fix what it says, then open omfp again. Data of an older omfp it cannot read can be moved aside: " +
    "omfp then starts afresh.</p></body></html>"
  );
}
