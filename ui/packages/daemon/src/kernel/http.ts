/**
 * The daemon's HTTP side (after the Rust daemon's `server.rs`): the WebSocket upgrade at `/api/ws`, refused with 403
 * when the request carries an `Origin` other than the daemon's own (`http(s)://<Host>`, PRT-003) or one of the
 * allowed origins (exact strings; a client without `Origin` is no browser and may connect); `/theme.css`, empty while
 * there is no user theme; `404` under the secret widget and file bases, not served yet; and the web bundle's static
 * files, with `index.html` (never cached) for every other path so the app can route it.
 */

import { stat } from "node:fs/promises";
import { join, sep } from "node:path";

/** Paths answered `404` rather than with the app: the widget and file bases (`/widgets/<key>`, `/files/<key>`). */
const RESERVED = ["/widgets/", "/files/"];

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
  const { pathname } = new URL(request.url);
  if (pathname === "/theme.css") {
    return new Response("", { headers: { "content-type": "text/css; charset=utf-8", "cache-control": "no-store" } });
  }
  if (webDir === undefined || RESERVED.some((prefix) => pathname.startsWith(prefix))) return notFound();
  const relative = safeRelative(pathname);
  if (relative === undefined) return notFound();
  const index = join(webDir, "index.html");
  if (relative !== "") {
    const path = join(webDir, relative);
    if (path !== index && (await stat(path).catch(() => undefined))?.isFile()) return new Response(Bun.file(path));
  }
  const page = Bun.file(index);
  if (!(await page.exists())) return notFound();
  return new Response(page, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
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
