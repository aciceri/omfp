/** Exercises offline shell precaching with browser-shaped fetch and CacheStorage fakes. */

import { expect, test } from "bun:test";
import { withViewAppManifest } from "../index-html.ts";
import { createShellCache, type ShellStorage } from "../src/shell-cache.ts";
import { OFFLINE_WIDGET_MARKER, offlineWidgetBase, timedWidgetPaths } from "../src/view/offline-widget.ts";

const origin = "https://omfp.example";
const config = {
  version: "test-v2",
  shell: { path: "/", integrity: "sha256-test-shell" },
  assets: [
    { path: "/main-012345.js", integrity: "sha256-test-main" },
    { path: "/chunk-678901.js", integrity: "sha256-test-chunk" },
  ],
  lazy: [{ path: "/chunk-optional.js", integrity: "sha256-test-optional" }],
};

function setup() {
  const caches = new Map<string, Map<string, Response>>([
    ["omfp-shell-test-v1", new Map()],
    ["another-app", new Map()],
  ]);
  const storage: ShellStorage = {
    open: async (name) => {
      let items = caches.get(name);
      if (items === undefined) {
        items = new Map();
        caches.set(name, items);
      }
      const entries = items;
      return {
        keys: async () => [...entries.keys()].map((url) => new Request(url)),
        delete: async (url) => entries.delete(url),
        match: async (url) => entries.get(url)?.clone(),
        put: async (url, response) => void entries.set(url, response),
      };
    },
    keys: async () => [...caches.keys()],
    delete: async (name) => caches.delete(name),
  };
  const requests: { request: Request; init: RequestInit | undefined }[] = [];
  let serve = (req: Request): Response =>
    new URL(req.url).pathname === "/"
      ? new Response(
          '<link rel="manifest" href="/manifest.webmanifest" crossorigin="use-credentials"><link rel="stylesheet" href="/theme.css" data-omfp-theme>',
          {
            headers: {
              "cache-control": "no-store",
              "content-type": "text/html",
              "content-security-policy": "default-src 'self'",
              "x-private-proxy": "test",
            },
          },
        )
      : new Response(`built asset ${req.url}`);
  const worker = createShellCache(origin, config, storage, async (input, init) => {
    const request = typeof input === "string" ? new Request(input, init) : input;
    requests.push({ request, init });
    return serve(request);
  });
  return {
    worker,
    caches,
    requests,
    network: (fn: typeof serve) => {
      serve = fn;
    },
  };
}

/** A browser navigation (Request's public constructor cannot set `navigate`). */
function navigate(path: string, headers?: HeadersInit): Request {
  const request = new Request(new URL(path, origin), headers === undefined ? undefined : { headers });
  Object.defineProperty(request, "mode", { value: "navigate" });
  return request;
}

// spec: UI-1600, UI-1702
test("starts from the warmed shell without network, with a safe per-view manifest and pristine cache key", async () => {
  const { worker, caches, network, requests } = setup();
  await worker.warm();
  network(() => {
    throw new Error("offline");
  });
  for (const [path, manifest] of [
    [
      "/app/%2Fsrv%2Fexample/chat?name=Messages%20%22%3E&full=1#thread=1",
      "/app/%2Fsrv%2Fexample/chat/manifest.webmanifest?name=Messages%20%22%3E&amp;full=1",
    ],
    [
      "/app/Home/dashboard?standalone=1&name=Dashboard&full=1#token=secret",
      "/app/Home/dashboard/manifest.webmanifest?standalone=1&amp;name=Dashboard&amp;full=1",
    ],
    ["/#token=secret", "/manifest.webmanifest"],
    ["/app/Other/status/", "/app/Other/status/manifest.webmanifest"],
  ] as const) {
    const response = await worker.respond(navigate(path));
    expect(await response?.text()).toBe(`<link rel="manifest" href="${manifest}" crossorigin="use-credentials">`);
    expect(response?.headers.get("content-security-policy")).toBe("default-src 'self'");
    expect(response?.headers.get("x-private-proxy")).toBeNull();
  }
  expect(requests).toHaveLength(3);
  expect(worker.respond(navigate("/app/Home/chat", { Authorization: "Bearer token" }))).toBeUndefined();
  expect([...(caches.get("omfp-shell-test-v2")?.keys() ?? [])]).toEqual([
    `${origin}/main-012345.js`,
    `${origin}/chunk-678901.js`,
    `${origin}/`,
  ]);
});

// spec: UI-1600
test("escapes view manifest links as attribute values", () => {
  expect(
    withViewAppManifest(
      '<link rel="manifest" href="/manifest.webmanifest" crossorigin="use-credentials">',
      '/app/home/"<view>',
      "?name=a&full=1",
    ),
  ).toBe(
    '<link rel="manifest" href="/app/home/&quot;&lt;view&gt;/manifest.webmanifest?name=a&amp;full=1" crossorigin="use-credentials">',
  );
});

// spec: UI-1600, UI-1601
test("keeps init, API, file, theme, app manifest and unrelated requests outside the worker", async () => {
  const { worker } = setup();
  for (const path of [
    "/api/ws",
    "/?code=secret",
    "/app/Home/chat?name=Chat&code=secret",
    "/files/secret/file.txt",
    "/widgets/secret/workspace/name/version/widget.tsx",
    "/widgets/secret/init/workspace/version/init.ts",
    "/theme.css",
    "/app/Home/chat/manifest.webmanifest",
    "/app/Home/chat/manifest.webmanifest?standalone=1",
    "/app/Home/chat?standalone=1&code=secret",
    "/?standalone=1",
    "/app/Home/chat/subpath",
    "/app/Home/%",
    "/kit",
    "https://other.invalid/main-012345.js",
  ]) {
    expect(worker.respond(navigate(path))).toBeUndefined();
    expect(worker.respond(new Request(new URL(path, origin)))).toBeUndefined();
  }
  expect(worker.respond(new Request(`${origin}/main-012345.js?token=secret`))).toBeUndefined();
  expect(worker.respond(new Request(`${origin}/main-012345.js`, { method: "POST" }))).toBeUndefined();
});

// spec: UI-1601
test("warms and reuses the built entry and static chunk on the first install, with no credentials and with integrity", async () => {
  const { worker, requests, caches, network } = setup();
  await worker.warm();
  await worker.clean();
  expect([...caches.keys()]).toEqual(["another-app", "omfp-shell-test-v2"]);
  expect(requests.map(({ request, init }) => [request.url, init?.integrity])).toEqual(
    [config.shell, ...config.assets].map(({ path, integrity }) => [new URL(path, origin).href, integrity]),
  );
  expect(
    requests.every(
      ({ init }) =>
        init?.credentials === "omit" &&
        init.cache === "no-store" &&
        init.redirect === "error" &&
        init.referrerPolicy === "no-referrer",
    ),
  ).toBe(true);
  network(() => {
    throw new Error("offline");
  });
  await worker.warm();
  const chunk = `${origin}/chunk-678901.js`;
  expect(await (await worker.respond(new Request(chunk)))?.text()).toBe(`built asset ${chunk}`);
  expect(requests).toHaveLength(3);
});

// spec: UI-1600, UI-1601
test("a partial or private precache does not advertise readiness or discard an older graph", async () => {
  const { worker, caches, network } = setup();
  network(
    (request) =>
      new Response(
        "body",
        new URL(request.url).pathname.includes("chunk-")
          ? { headers: { Vary: "Cookie", "Cache-Control": "private" } }
          : { headers: { "content-type": "text/html" } },
      ),
  );
  await worker.warm();
  await worker.clean();
  expect(caches.get("omfp-shell-test-v2")?.has(`${origin}/`)).not.toBe(true);
  expect(caches.has("omfp-shell-test-v1")).toBe(true);
  network(() => new Response("unauthorized", { status: 401 }));
  expect((await worker.respond(navigate("/app/Home/chat")))?.status).toBe(401);
});

// spec: UI-1601
test("only fetches optional release chunks after a browser asks, enforcing integrity before cache reuse", async () => {
  const { worker, requests, network, caches } = setup();
  await worker.warm();
  const url = `${origin}/chunk-optional.js`;
  expect(caches.get("omfp-shell-test-v2")?.has(url)).toBe(false);
  const pending: Promise<unknown>[] = [];
  const first = await worker.respond(new Request(url), (promise) => pending.push(promise));
  expect(await first?.text()).toBe(`built asset ${url}`);
  expect(requests).toHaveLength(4);
  expect(requests.at(-1)?.init).toMatchObject({ integrity: "sha256-test-optional", credentials: "omit" });
  await Promise.all(pending);
  network(() => {
    throw new Error("offline");
  });
  expect(await (await worker.respond(new Request(url)))?.text()).toBe(`built asset ${url}`);
  expect(requests).toHaveLength(4);
});

// spec: UI-1601
test("falls back to normal network semantics, without saving a lazy asset refused by an authenticating proxy", async () => {
  const { worker, requests, network, caches } = setup();
  await worker.warm();
  const url = `${origin}/chunk-optional.js`;
  network(() => {
    const anonymous = requests.at(-1)?.init?.credentials === "omit";
    return new Response(anonymous ? "anonymous denied" : "live asset", { status: anonymous ? 401 : 200 });
  });
  const pending: Promise<unknown>[] = [];
  const original = new Request(url, { credentials: "include" });
  expect(await (await worker.respond(original, (promise) => pending.push(promise)))?.text()).toBe("live asset");
  expect(requests.at(-1)?.request).toBe(original);
  await Promise.all(pending);
  expect(caches.get("omfp-shell-test-v2")?.has(url)).toBe(false);
});

// spec: UI-1600
test("retries an interrupted first warm in the background without blocking the next network navigation", async () => {
  const { worker, network, caches } = setup();
  network(() => {
    throw new Error("offline");
  });
  await worker.warm();
  network((request) => new Response(new URL(request.url).pathname, { headers: { "content-type": "text/html" } }));
  const pending: Promise<unknown>[] = [];
  const response = await worker.respond(navigate("/app/home/chat"), (promise) => pending.push(promise));
  expect(await response?.text()).toBe("/app/home/chat");
  await Promise.all(pending);
  expect(caches.get("omfp-shell-test-v2")?.has(`${origin}/`)).toBe(true);
});

function script(path: string): Request {
  const request = new Request(new URL(path, origin));
  Object.defineProperty(request, "destination", { value: "script" });
  return request;
}

// spec: UI-1601
test("captures exact opted-in widget JS under hashed aliases only and never uses them for live URLs", async () => {
  const { worker, caches, network, requests } = setup();
  const base = "/widgets/test-capability-0123456789";
  const localBase = await offlineWidgetBase(base);
  expect(localBase).toMatch(/^\/_omfp-offline\/widgets\/[a-f0-9]{64}$/);
  const relativePaths = ["/scope/widget/build1/src/index.tsx", "/scope/widget/build1/src/helper"];
  const pending: Promise<unknown>[] = [];
  const capture = (request: Request) => worker.respond(request, (promise) => pending.push(promise));
  network(
    () =>
      new Response("export const widget = 1;", {
        headers: { "content-type": "text/javascript", [OFFLINE_WIDGET_MARKER]: "1", "x-private-metadata": "secret" },
      }),
  );
  for (const relativePath of relativePaths) {
    expect((await capture(script(base + relativePath)))?.headers.get("x-private-metadata")).toBe("secret");
  }
  await Promise.all(pending);
  expect([...(caches.get("omfp-widget-test-v2")?.keys() ?? [])]).toEqual(
    relativePaths.map((path) => `${origin}${localBase}${path}`),
  );
  const alias = `${localBase}${relativePaths[0]}`;
  const cached = await capture(script(alias));
  expect(await cached?.text()).toBe("export const widget = 1;");
  expect(cached?.headers.get("x-private-metadata")).toBeNull();
  expect(cached?.headers.get(OFFLINE_WIDGET_MARKER)).toBeNull();
  expect(cached?.headers.get("cross-origin-resource-policy")).toBe("same-origin");
  expect(cached?.url).toBe("");
  expect(capture(new Request(`${origin}${alias}`))).toBeUndefined();
  expect((await capture(script(`${localBase}/scope/widget/build2/src/index.tsx`)))?.status).toBe(404);
  expect(requests).toHaveLength(2);
  network(() => new Response(null, { status: 403 }));
  expect((await capture(script(base + relativePaths[0])))?.status).toBe(403);
  await Promise.all(pending);
});

// spec: UI-1601
test("recaptures only the early widget's observed, opted-in JS graph, and does not refetch a cached version", async () => {
  const { worker, network, requests } = setup();
  const base = "/widgets/test-capability-0123456789";
  const prefix = `${base}/scope/widget/build1`;
  const paths = timedWidgetPaths(origin, `${prefix}/index.tsx`, [
    { name: `${origin}${prefix}/helper` },
    { name: `${origin}${base}/scope/other/build1/index.tsx` },
    { name: `https://outside.invalid${prefix}/outside.js` },
    { name: `${origin}${prefix}/query.js?token=private` },
  ]);
  expect(paths).toEqual([`${prefix}/index.tsx`, `${prefix}/helper`]);
  network(
    () =>
      new Response("export {}", {
        headers: { "content-type": "text/javascript", [OFFLINE_WIDGET_MARKER]: "1" },
      }),
  );
  await worker.capture([...paths, "/api/private", `${base}/init/scope/build1/init.ts`]);
  await worker.capture(paths);
  expect(requests.map(({ request }) => request.url)).toEqual(paths.map((path) => origin + path));
  const alias = await offlineWidgetBase(base);
  expect(await (await worker.respond(script(`${alias}/scope/widget/build1/helper`)))?.text()).toBe("export {}");
});

// spec: UI-1601
test("does not cache arbitrary served files, unmarked code, redirects, failures, or oversized widgets", async () => {
  const { worker, caches, network } = setup();
  const pending: Promise<unknown>[] = [];
  const base = "/widgets/test-capability-0123456789";
  const capture = (request: Request) => worker.respond(request, (promise) => pending.push(promise));
  expect(capture(script(`${base}/init/scope/build1/init.ts`))).toBeUndefined();
  const path = `${base}/scope/widget/build1/file`;
  expect(capture(script(`${path}?token=secret`))).toBeUndefined();
  const marked = { "content-type": "text/javascript", [OFFLINE_WIDGET_MARKER]: "1" };
  const redirected = new Response("export {}", { headers: marked });
  Object.defineProperty(redirected, "redirected", { value: true });
  for (const response of [
    redirected,
    new Response("export {}", { headers: { "content-type": "text/javascript" } }),
    new Response("file data", { headers: { ...marked, "content-type": "text/plain" } }),
    new Response("export {}", { status: 404, headers: marked }),
    new Response("export {}", { headers: { ...marked, "cache-control": "no-store" } }),
    new Response("x".repeat(256 * 1024 + 1), { headers: marked }),
  ]) {
    network(() => response);
    expect(await capture(script(path))).toBe(response);
  }
  await Promise.all(pending);
  expect(caches.has("omfp-widget-test-v2")).toBe(false);
});
