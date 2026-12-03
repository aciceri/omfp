/**
 * What the desktop window decides, without Electron: the URLs it opens (UI-214, PRT-002), where its page may go
 * (DMN-182, UI-678), new windows (UI-047), downloads (UI-791), permissions, the page zoom (UI-281, UI-283), and the
 * page saying why the local daemon did not start (UI-1004).
 */

import { existsSync } from "node:fs";
import { join, parse } from "node:path";

/** What a window opens on (UI-214): an existing thread, or the new thread of a workspace, and the view shown with it. */
export interface Launch {
  thread?: string | undefined;
  workspace?: string | undefined;
  view?: string | undefined;
  prompt?: string | undefined;
}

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
  for (const key of ["thread", "workspace", "view", "prompt"] as const) {
    const value = launch[key];
    if (value !== undefined) parameters.push(`${key}=${fragmentValue(value)}`);
  }
  const url = new URL(base);
  url.hash = parameters.join("&");
  return url.href;
}

/**
 * The line `omfp desktop` prints for a browser (UI-004, DMN-181): the URL with the token only to a terminal; to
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

/** The thread a new-window request of the daemon's own page names (`#thread=<id>`, UI-047). */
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
 * The permissions of the daemon's own page (DMN-182): the UI's notifications, the microphone for live voice (UI-251),
 * the clipboard (TRM-109: the terminal's paste).
 */
export const PAGE_PERMISSIONS: readonly string[] = [
  "notifications",
  "media",
  "clipboard-read",
  "clipboard-sanitized-write",
];

/**
 * Whether a permission request is granted: only to the daemon's own top-level page (`requester` is its origin), only
 * `allowed` ones, a media request only for audio (live voice).
 */
export function grants(
  permission: string,
  requester: string,
  origin: string,
  mediaTypes: readonly string[] | undefined,
  allowed: readonly string[] = PAGE_PERMISSIONS,
): boolean {
  if (requester !== origin || !allowed.includes(permission)) return false;
  return permission !== "media" || (mediaTypes ?? []).every((type) => type === "audio");
}

/** A zoom command (UI-281, UI-283). */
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

/** The start-failure page (UI-1004): what failed, where the daemon's log is, its last lines, what usually fixes it. */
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
