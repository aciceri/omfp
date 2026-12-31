/** The bundle's `index.html` (build.ts), the favicon files it links and its web app manifest. */

/** The favicon (UI-222): the logo's `π` (UI-220) from docs/brand (`just brand`), copied into `dist/` as `name`. */
export const FAVICONS: readonly { source: string; name: string; link: string }[] = [
  {
    source: "docs/brand/icon-32.png",
    name: "icon-32.png",
    link: '<link rel="icon" href="/icon-32.png" type="image/png" sizes="32x32">',
  },
  {
    source: "docs/brand/icon.svg",
    name: "icon.svg",
    link: '<link rel="icon" href="/icon.svg" type="image/svg+xml" sizes="any">',
  },
];

/**
 * The installed web app's icons (UI-425): the desktop icon's mark `[π]` (UI-222) on a transparent square, rendered by
 * `just brand` at the two sizes Chromium asks of an installable app, copied into `dist/` as `name`.
 */
export const APP_ICONS: readonly { source: string; name: string; size: number }[] = [
  { source: "docs/brand/app-icon-192.png", name: "app-icon-192.png", size: 192 },
  { source: "ui/packages/desktop/icons/icon.png", name: "app-icon-512.png", size: 512 },
];

/** Where the bundle serves {@link webManifest}. */
export const MANIFEST_NAME = "manifest.webmanifest";

// With the page's cookies, or a server before the daemon that wants a sign-in refuses the manifest (UI-425).
const MANIFEST_LINK = `<link rel="manifest" href="/${MANIFEST_NAME}" crossorigin="use-credentials">`;
export const USER_THEME_LINK = '<link rel="stylesheet" href="/theme.css" data-omfp-theme>';

/** The query parameter that opens the page served before the current one (UI-1874). */
export const PREVIOUS_PAGE = "previous";
const MARK_META = "omfp-release";

/** What the page `html` calls itself (UI-1870); `null` for one built without a mark. */
export function releaseMark(html: string): string | null {
  return new RegExp(`<meta name="${MARK_META}" content="([0-9a-f]+)">`).exec(html)?.[1] ?? null;
}

/** The mark of the page `document` was opened with. */
export function pageMark(page: Pick<Document, "querySelector">): string | null {
  return page.querySelector(`meta[name="${MARK_META}"]`)?.getAttribute("content") ?? null;
}

/** How long a page may stay empty before it offers the one before it. */
const EMPTY_PAGE_MS = 20_000;

/**
 * Runs before and without the bundle, so a bundle that does not start cannot take the way back with it (UI-1874). The
 * app replaces the content of `#root` once it draws.
 */
const WAY_BACK = `<script>setTimeout(() => {
  const root = document.getElementById("root");
  if (root.childElementCount > 0) return;
  const link = document.createElement("a");
  link.href = "/?${PREVIOUS_PAGE}";
  link.textContent = "open the version before the last update";
  const text = document.createElement("p");
  text.style.cssText = "font: 16px/1.5 system-ui; margin: 3rem 1.5rem";
  text.append("omfp is still loading. If it stays like this, ", link, ".");
  root.append(text);
}, ${EMPTY_PAGE_MS});</script>`;

/** The daemon's installed view navigation and manifest paths (UI-1008, UI-1600). */
export function viewAppPath(pathname: string): { path: string; view: string; manifest: boolean } | undefined {
  const match = /^(\/app\/([^/]+)\/([^/]+))(?:\/([^/]*))?$/.exec(pathname);
  if (match === null) return undefined;
  const [, path = "", workspace = "", view = "", tail = ""] = match;
  if (tail !== "" && tail !== MANIFEST_NAME) return undefined;
  try {
    const title = decodeURIComponent(view).trim();
    if (decodeURIComponent(workspace).trim() === "" || title === "") return undefined;
    return { path, view: title, manifest: tail === MANIFEST_NAME };
  } catch {
    return undefined;
  }
}

/** The app mode shared by launch URLs, manifests and notification routing (UI-1021, UI-1702). */
export function viewAppMode(params: URLSearchParams): "standalone" | "full" | "plain" {
  if (params.get("standalone") === "1") return "standalone";
  if (params.get("full") === "1") return "full";
  return "plain";
}

/** Points the generic HTML at the view app's manifest, keeping its launch query intact. */
export function withViewAppManifest(html: string, appPath: string, search: string): string {
  const href = `${appPath}/${MANIFEST_NAME}${search}`
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
  return html.replace(MANIFEST_LINK, () => `<link rel="manifest" href="${href}" crossorigin="use-credentials">`);
}

/** A web app manifest, as far as the bundle writes one. */
export interface WebManifest {
  readonly id: string;
  readonly name: string;
  readonly short_name: string;
  readonly start_url: string;
  readonly scope: string;
  readonly display: "standalone";
  readonly icons: readonly { src: string; type: string; sizes: string }[];
}

/**
 * The web app manifest (UI-425): installed from a phone's browser, the app opens `standalone`, in a window of its own
 * without the browser's title and URL bar, at the daemon's root (the token stays in the page's storage, UI-002).
 */
export function webManifest(): WebManifest {
  return {
    id: "/",
    name: "omfp",
    short_name: "omfp",
    start_url: "/",
    scope: "/",
    display: "standalone",
    icons: APP_ICONS.map(({ name, size }) => ({ src: `/${name}`, type: "image/png", sizes: `${size}x${size}` })),
  };
}

/**
 * The favicon, the web app manifest, the import map, the bundle's CSS, then the user theme (`/theme.css`, UI-091, so its
 * tokens win), and the app entry. Android's on-screen keyboard resizes the layout viewport
 * (`interactive-widget=resizes-content`, UI-424), so the app, as tall as the window, ends above it; iOS ignores that, and
 * the frame follows the visual viewport instead (UI-1863). The page never zooms, as an app does not (UI-1885).
 */
export function indexHtml({
  importMap,
  styles,
  main,
}: {
  importMap: { imports: Record<string, string> };
  /** URLs of the bundle's stylesheets. */
  styles: readonly string[];
  /** URL of the app entry. */
  main: string;
}): string {
  // The hashed names of what the page loads say which build it is.
  const mark = new Bun.CryptoHasher("sha256").update(JSON.stringify([importMap, styles, main])).digest("hex");
  return [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, interactive-widget=resizes-content">',
    `<meta name="${MARK_META}" content="${mark.slice(0, 16)}">`,
    "<title>omfp</title>",
    ...FAVICONS.map(({ link }) => link),
    MANIFEST_LINK,
    `<script type="importmap">${JSON.stringify(importMap)}</script>`,
    ...styles.map((href) => `<link rel="stylesheet" href="${href}">`),
    USER_THEME_LINK,
    "</head>",
    "<body>",
    '<div id="root"></div>',
    WAY_BACK,
    `<script type="module" src="${main}"></script>`,
    "</body>",
    "</html>",
    "",
  ].join("\n");
}
