/** Identifies the browser-only, capability-free copy of a declared widget module (UI-1601). */

export const OFFLINE_WIDGET_PREFIX = "/_omfp-offline/widgets/";
export const OFFLINE_WIDGET_MARKER = "X-Omfp-Offline-Module";
export const CAPTURE_WIDGET_PATHS = "omfp-capture-widget-paths";
export const CAPTURE_WIDGET_PATH_LIMIT = 128;
const WIDGET_BASE = /^\/widgets\/([A-Za-z0-9_-]{16,})$/;

/** A declared widget path after its base, never a window module or init list. */
export function widgetModuleTail(path: string): boolean {
  const match = /^\/([^/]+)\/([^/]+)\/[^/]+\/.+$/.exec(path);
  return match !== null && match[1] !== "init" && match[2] !== ".window";
}

/** Separates a live request into its capability base and real widget path. */
export function liveWidgetModulePath(path: string): { base: string; rest: string } | undefined {
  const [, base, rest] = /^(\/widgets\/[A-Za-z0-9_-]{16,})(\/.*)$/.exec(path) ?? [];
  return base !== undefined && rest !== undefined && widgetModuleTail(rest) ? { base, rest } : undefined;
}

/** A successful early import's graph, limited to real, same-origin paths under that widget's version. */
export function timedWidgetPaths(
  origin: string,
  path: string,
  resources: readonly Pick<PerformanceEntry, "name">[],
): readonly string[] {
  const widget = liveWidgetModulePath(path);
  if (widget === undefined) return [];
  const prefix = `${widget.base}${widget.rest.split("/").slice(0, 4).join("/")}/`;
  const paths = new Set([path]);
  for (const { name } of resources) {
    if (paths.size >= CAPTURE_WIDGET_PATH_LIMIT) break;
    const url = new URL(name, origin);
    if (url.origin === origin && url.search === "" && url.hash === "" && url.pathname.startsWith(prefix)) {
      paths.add(url.pathname);
    }
  }
  return [...paths];
}

/** A stable alias for this daemon epoch, retaining no credential. Never use as an online module URL. */
export async function offlineWidgetBase(widgetBase: string): Promise<string | undefined> {
  const secret = WIDGET_BASE.exec(widgetBase)?.[1];
  if (secret === undefined || globalThis.crypto?.subtle === undefined) return undefined;
  try {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret));
    const key = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
    return `${OFFLINE_WIDGET_PREFIX}${key}`;
  } catch {
    return undefined;
  }
}
