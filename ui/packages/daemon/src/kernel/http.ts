/**
 * The daemon's HTTP side (after the Rust daemon's `server.rs`). Every request first passes the `Host` check (DMN-935):
 * the daemon answers only under `localhost`, an IP address or its own listen name, on its own port, or under the host
 * of an allowed origin; a page reaching it under another name (DNS rebinding: an attacker's name resolving to the
 * daemon's address) gets 403 and so cannot even take the slots of connections waiting for their hello. Then: the
 * WebSocket upgrade at `/api/ws`, refused with 403 when the request carries an `Origin` other than the daemon's own
 * (`http(s)://<Host>`) or one of the allowed origins (exact strings; a client without `Origin` is no browser
 * and may connect); `/theme.css`, empty while there is no user theme; `404` under the secret widget and file bases
 * nobody routes; and the web bundle's static files, with `index.html` (never cached) for every other path so the app
 * can route it. A view's app links its own generated manifest (UI-1008, UI-1021).
 */

import { stat } from "node:fs/promises";
import { isIP } from "node:net";
import { join, sep } from "node:path";
import { MANIFEST_NAME, webManifest } from "../../../app/index-html.ts";

/** Paths answered `404` rather than with the app: the widget and file bases (`/widgets/<key>`, `/files/<key>`). */
const RESERVED = ["/widgets/", "/files/"];

/**
 * Whether a request with this `Host` header may be answered: none (no browser sends a request without one), the host
 * of an allowed origin, or `localhost`, an IP address or `listenName` with the daemon's `port`. A name an attacker
 * controls can be pointed at the daemon's address; an IP address or `localhost` cannot be taken over that way.
 */
export function hostAllowed(
  host: string | null,
  port: number,
  listenName: string,
  allowedOrigins: readonly string[],
): boolean {
  if (host === null) return true;
  const lower = host.toLowerCase();
  if (allowedOrigins.some((origin) => originHost(origin) === lower)) return true;
  const match = /^(\[[^\]]*\]|[^:]*)(?::(\d+))?$/.exec(lower);
  if (match === null) return false;
  const name = match[1] ?? "";
  // A `Host` without a port is the scheme's default; the daemon serves plain HTTP.
  const hostPort = match[2] === undefined ? 80 : Number(match[2]);
  if (hostPort !== port) return false;
  const bare = name.startsWith("[") ? name.slice(1, -1) : name;
  return bare === "localhost" || isIP(bare) !== 0 || bare === listenName.toLowerCase();
}

/** The `host[:port]` of an origin, lowercase; `undefined` when it is no URL. */
function originHost(origin: string): string | undefined {
  try {
    return new URL(origin).host.toLowerCase();
  } catch {
    return undefined;
  }
}

/** Whether a WebSocket upgrade with this `Origin` may proceed: none, the daemon's own, or one of `allowed`. */
export function originAllowed(origin: string | null, host: string | null, allowed: readonly string[]): boolean {
  if (origin === null || allowed.includes(origin)) return true;
  return host !== null && (origin === `http://${host}` || origin === `https://${host}`);
}

/** Answers a request that is no WebSocket upgrade. */
export async function serveHttp(request: Request, webDir: string | undefined): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("method not allowed", { status: 405 });
  }
  const url = new URL(request.url);
  const { pathname } = url;
  if (pathname === "/theme.css") {
    return new Response("", { headers: { "content-type": "text/css; charset=utf-8", "cache-control": "no-store" } });
  }
  if (webDir === undefined || RESERVED.some((prefix) => pathname.startsWith(prefix))) return notFound();
  const app = viewAppPath(pathname);
  // App parameters may encode a folder with slashes. They are never used as file paths.
  const relative = app === undefined ? safeRelative(pathname) : "";
  if (relative === undefined) return notFound();
  const index = join(webDir, "index.html");
  if (relative !== "") {
    const path = join(webDir, relative);
    if (path !== index && (await stat(path).catch(() => undefined))?.isFile()) return new Response(Bun.file(path));
  }
  const page = Bun.file(index);
  if (!(await page.exists())) return notFound();
  const headers = { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" };
  if (app === undefined) return new Response(page, { headers });

  if (app.manifest) {
    const name = url.searchParams.get("name") ?? app.view;
    return Response.json(
      {
        ...webManifest(),
        id: app.path + (url.searchParams.get("full") === "1" ? "?full=1" : ""),
        scope: app.path,
        start_url: app.path + url.search,
        name,
        short_name: name,
      },
      { headers: { "content-type": "application/manifest+json", "cache-control": "no-store" } },
    );
  }

  const href = `${app.path}/${MANIFEST_NAME}${url.search}`.replaceAll("&", "&amp;").replaceAll('"', "&quot;");
  const html = (await page.text()).replace(
    `<link rel="manifest" href="/${MANIFEST_NAME}">`,
    () => `<link rel="manifest" href="${href}">`,
  );
  return new Response(html, { headers });
}

/** An app shell or manifest URL. Like the window's launch parser, accept encoded segments and a shell's trailing slash. */
function viewAppPath(pathname: string): { path: string; view: string; manifest: boolean } | undefined {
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

function notFound(): Response {
  return new Response("not found", { status: 404, headers: { "cache-control": "no-store" } });
}

/** The URL path as a path relative to the bundle; `undefined` when a segment leaves it or does not decode. */
function safeRelative(pathname: string): string | undefined {
  const parts: string[] = [];
  for (const segment of pathname.split("/")) {
    let part: string;
    try {
      part = decodeURIComponent(segment);
    } catch {
      return undefined;
    }
    if (part === "" || part === ".") continue;
    if (part === ".." || part.includes("/") || part.includes(sep) || part.includes("\0")) return undefined;
    parts.push(part);
  }
  return parts.join(sep);
}
