/**
 * HTTP routes of features (`KernelContext.http`): `route(prefix, handler)` serves `prefix` itself and every path under
 * `prefix/`; the longest matching prefix wins, and the handler gets the rest of the path after `prefix/` (decoded as
 * the URL has it, `""` for `prefix` itself). Routes come before the kernel's own answers (`/theme.css`, the web
 * bundle, `404` under the secret bases), so a path nobody routes keeps those. `/api/ws` is the kernel's.
 *
 * The secret bases are made per daemon start: `widgetBase` (`/widgets/<key>`, widget modules, DMN-972) and `fileBase`
 * (`/files/<key>`, raw workspace files and uploads, DMN-250, DMN-2093), as `system.hello` reports them, and `imageBase` (`/images/<key>`, the
 * images of threads' topics, DMN-1697), which the topics' image URLs carry; a feature serving them routes them.
 */

import type { HttpHandler, HttpRoutes } from "./context.ts";
import { secret } from "./ids.ts";

/** The kernel's WebSocket path, never routed. */
const WEBSOCKET_PATH = "/api/ws";

/** The routes of one daemon. */
export class Routes implements HttpRoutes {
  readonly widgetBase = `/widgets/${secret()}`;
  readonly fileBase = `/files/${secret()}`;
  readonly imageBase = `/images/${secret()}`;
  readonly #routes = new Map<string, HttpHandler>();

  route(prefix: string, handler: HttpHandler): void {
    if (!prefix.startsWith("/") || prefix.endsWith("/") || prefix.includes("?") || prefix.includes("#")) {
      throw new Error(`invalid route prefix ${prefix}: write /path without a trailing slash`);
    }
    if (prefix === WEBSOCKET_PATH || WEBSOCKET_PATH.startsWith(`${prefix}/`)) {
      throw new Error(`route ${prefix} would take the WebSocket path`);
    }
    if (this.#routes.has(prefix)) throw new Error(`route ${prefix} is already defined`);
    this.#routes.set(prefix, handler);
  }

  /** The answer of the longest route matching the request's path; `undefined` when none matches. */
  serve(request: Request): Promise<Response> | undefined {
    const { pathname } = new URL(request.url);
    let best: string | undefined;
    for (const prefix of this.#routes.keys()) {
      if ((pathname === prefix || pathname.startsWith(`${prefix}/`)) && prefix.length > (best?.length ?? -1)) {
        best = prefix;
      }
    }
    const handler = best === undefined ? undefined : this.#routes.get(best);
    if (best === undefined || handler === undefined) return undefined;
    const rest = pathname.slice(best.length + 1);
    // A handler that throws, synchronously or not, answers a rejected promise.
    return (async () => await handler(request, rest))();
  }
}
