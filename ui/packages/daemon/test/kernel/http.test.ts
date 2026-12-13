// The kernel's HTTP side against a real daemon: the web bundle with its `index.html` fallback, `/theme.css`, the
// secret bases answering 404, the `Host` and `Origin` checks, and the routes of features.

import { afterEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { indexHtml, webManifest } from "../../../app/index-html.ts";
import type { Feature } from "../../src/index.ts";
import { RawSocket, removeDir, type TestDaemon, testDaemon, testDaemonPaths, within } from "./support.ts";

const running: TestDaemon[] = [];
const INDEX = indexHtml({
  importMap: { imports: { react: "/assets/react.js" } },
  styles: ["/assets/app.css"],
  main: "/assets/app.js",
});

afterEach(async () => {
  for (const test of running.splice(0)) {
    await test.stop();
    removeDir(test);
  }
});

/** A daemon serving a bundle with `index.html`, `assets/app.js` and `manifest.webmanifest`. */
async function withBundle(): Promise<{ test: TestDaemon; base: string }> {
  const paths = testDaemonPaths();
  const web = join(paths.dir, "web");
  mkdirSync(join(web, "assets"), { recursive: true });
  writeFileSync(join(web, "index.html"), INDEX);
  writeFileSync(join(web, "assets", "app.js"), "console.log('app');");
  writeFileSync(join(web, "manifest.webmanifest"), JSON.stringify(webManifest()));
  const test = await testDaemon({ webDir: web }, paths);
  running.push(test);
  return { test, base: `http://127.0.0.1:${test.daemon.port}` };
}

test("the bundle's files are served, other paths get index.html", async () => {
  const { base } = await withBundle();
  const script = await fetch(`${base}/assets/app.js`);
  expect(script.status).toBe(200);
  expect(script.headers.get("content-type")).toContain("javascript");
  expect(await script.text()).toBe("console.log('app');");
  for (const path of ["/", "/threads/01ABC", "/assets/missing.js", "/index.html"]) {
    const page = await fetch(`${base}${path}`);
    expect(page.status).toBe(200);
    expect(page.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(page.headers.get("cache-control")).toBe("no-store");
    expect(await page.text()).toBe(INDEX);
  }
  // A path leaving the bundle never reaches the file it names.
  expect(await (await fetch(`${base}/%2e%2e/data/omfp.sqlite`)).text()).toBe(INDEX);
  expect((await fetch(`${base}/widgets/key/x.js`)).status).toBe(404);
  expect((await fetch(`${base}/files/key/a.txt`)).status).toBe(404);
  // An image URL of an earlier start of the daemon (DMN-1697).
  expect((await fetch(`${base}/images/key/01ABC/${"0".repeat(64)}`)).status).toBe(404);
  const theme = await fetch(`${base}/theme.css`);
  expect(theme.headers.get("content-type")).toBe("text/css; charset=utf-8");
  expect(await theme.text()).toBe("");
});

// spec: UI-425, UI-676, UI-1008, UI-1021, UI-1702
test("view apps link their own manifest and launch plain, full and standalone installs on the requested view", async () => {
  const { base } = await withBundle();
  const global = await fetch(`${base}/manifest.webmanifest`);
  expect(global.headers.get("content-type")).toContain("application/manifest+json");
  expect(await global.json()).toMatchObject({ id: "/", start_url: "/", scope: "/" });

  const folderView = "/app/%2Fprojects%2Fexample/My%20view";
  for (const [path, search, name, idQuery] of [
    ["/app/workspace/Inbox", "", "Inbox", ""],
    [folderView, "?name=Review+%26+notes", "Review & notes", ""],
    [folderView, "?name=Review+%26+notes&full=1", "Review & notes", "?full=1"],
    [folderView, "?standalone=1", "My view", "?standalone=1"],
    [folderView, "?name=Review+%26+notes&full=1&standalone=1", "Review & notes", "?standalone=1"],
    [folderView, "?standalone=0&full=1", "My view", "?full=1"],
  ] as const) {
    const manifestUrl = `${path}/manifest.webmanifest${search}`;
    const manifest = await fetch(base + manifestUrl);
    expect(manifest.status).toBe(200);
    expect(manifest.headers.get("content-type")).toContain("application/manifest+json");
    expect(manifest.headers.get("cache-control")).toBe("no-store");
    expect(await manifest.json()).toEqual({
      ...webManifest(),
      id: path + idQuery,
      start_url: path + search,
      scope: path,
      name,
      short_name: name,
    });

    const pageUrl = base + path + search;
    const page = await fetch(pageUrl);
    expect(page.status).toBe(200);
    expect(page.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(page.headers.get("cache-control")).toBe("no-store");
    expect(page.headers.get("content-security-policy")).toBeNull();
    expect(await page.text()).toBe(
      INDEX.replace('href="/manifest.webmanifest"', `href="${manifestUrl.replaceAll("&", "&amp;")}"`),
    );

    for (const [url, type] of [
      [pageUrl, "text/html"],
      [base + manifestUrl, "application/manifest+json"],
    ] as const) {
      const head = await fetch(url, { method: "HEAD" });
      expect(head.status).toBe(200);
      expect(head.headers.get("content-type")).toContain(type);
      expect(head.headers.get("cache-control")).toBe("no-store");
      expect(await head.text()).toBe("");
    }
  }
});

test("a WebSocket upgrade from a foreign origin is refused, the daemon's own origin is accepted", async () => {
  const { test, base } = await withBundle();
  expect(
    (
      await fetch(`${base}/api/ws`, {
        headers: {
          origin: "http://evil.example",
          connection: "Upgrade",
          upgrade: "websocket",
          "sec-websocket-version": "13",
          "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
        },
      })
    ).status,
  ).toBe(403);
  const foreign = RawSocket.open(test.daemon.url, { Origin: "http://evil.example" });
  await expect(foreign).rejects.toThrow("closed before opening");
  const own = await RawSocket.open(test.daemon.url, { Origin: base });
  own.close();
  const native = await RawSocket.ready(test.daemon);
  native.close();
});

test("an allowed origin may open a WebSocket, compared as an exact string", async () => {
  const test = await testDaemon({ allowedOrigins: ["https://omfp.example.ts.net"] });
  running.push(test);
  const allowed = await RawSocket.open(test.daemon.url, { Origin: "https://omfp.example.ts.net" });
  allowed.close();
  for (const origin of ["https://omfp.example.ts.net/", "http://omfp.example.ts.net", "https://other.example"]) {
    await expect(RawSocket.open(test.daemon.url, { Origin: origin })).rejects.toThrow("closed before opening");
  }
});

test("features route paths, under the secret bases too; the longest prefix wins, other paths keep the kernel's", async () => {
  let bases: { widgetBase: string; fileBase: string } | undefined;
  const routed: Feature = {
    install(k) {
      bases = { widgetBase: k.http.widgetBase, fileBase: k.http.fileBase };
      // The daemon's own features route the bases themselves: a longer prefix under one wins over them.
      k.http.route(`${k.http.widgetBase}/probe`, (_request, rest) => new Response(`widget:${rest}`));
      k.http.route("/x", (_request, rest) => new Response(`x:${rest}`));
      k.http.route("/x/y", (_request, rest) => new Response(`xy:${rest}`));
      k.http.route("/boom", () => {
        throw new Error("boom");
      });
      expect(() => k.http.route("/api", () => new Response(""))).toThrow("WebSocket");
      expect(() => k.http.route("/x", () => new Response(""))).toThrow("already defined");
    },
  };
  const test = await testDaemon({ features: [routed] });
  running.push(test);
  const base = `http://127.0.0.1:${test.daemon.port}`;
  const text = async (path: string) => {
    const response = await fetch(`${base}${path}`);
    return `${response.status} ${await response.text()}`;
  };
  const raw = await RawSocket.ready(test.daemon);
  const hello = raw.frames.find((frame) => frame.type === "response");
  expect(hello).toMatchObject({ result: bases ?? {} });
  raw.close();
  expect(await text(`${bases?.widgetBase}/probe/src/view.tsx`)).toBe("200 widget:src/view.tsx");
  expect(await text("/x")).toBe("200 x:");
  expect(await text("/x/a/b")).toBe("200 x:a/b");
  expect(await text("/x/y/z")).toBe("200 xy:z");
  expect((await fetch(`${base}/xz`)).status).toBe(404);
  expect((await fetch(`${base}/boom`)).status).toBe(500);
});

/** The status of a raw HTTP/1.1 request to the daemon with exactly these headers (fetch would set `Host` itself). */
async function statusOf(port: number, path: string, headers: Record<string, string>): Promise<number> {
  const { promise, resolve, reject } = Promise.withResolvers<number>();
  let received = "";
  const socket = await Bun.connect({
    hostname: "127.0.0.1",
    port,
    socket: {
      data(_socket, chunk) {
        received += chunk.toString();
        const status = /^HTTP\/1\.1 (\d{3})/.exec(received);
        if (status !== null) resolve(Number(status[1]));
      },
      close() {
        reject(new Error(`no status line in ${JSON.stringify(received)}`));
      },
      error(_socket, error) {
        reject(error);
      },
    },
  });
  const lines = Object.entries(headers).map(([name, value]) => `${name}: ${value}`);
  socket.write(`GET ${path} HTTP/1.1\r\n${lines.join("\r\n")}\r\nConnection: close\r\n\r\n`);
  try {
    return await within(`the status of ${path}`, promise);
  } finally {
    socket.end();
  }
}

// spec: DMN-935
test("the daemon answers only under its own host names: a rebound name gets 403, even for an upgrade", async () => {
  const test = await testDaemon({ allowedOrigins: ["https://omfp.example.ts.net"] });
  running.push(test);
  const port = test.daemon.port;
  const upgrade = {
    Upgrade: "websocket",
    Connection: "Upgrade",
    "Sec-WebSocket-Version": "13",
    "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
  };
  for (const host of [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`, `192.168.1.20:${port}`]) {
    expect([host, await statusOf(port, "/theme.css", { Host: host })]).toEqual([host, 200]);
  }
  expect(await statusOf(port, "/theme.css", { Host: "omfp.example.ts.net" })).toBe(200);
  for (const host of [
    `evil.example:${port}`,
    "evil.example",
    `127.0.0.1:${port + 1}`,
    `localhost.evil.example:${port}`,
  ]) {
    expect([host, await statusOf(port, "/theme.css", { Host: host })]).toEqual([host, 403]);
  }
  // The pre-login slots stay out of reach: the upgrade is refused before it is counted.
  expect(
    await statusOf(port, "/api/ws", {
      Host: `evil.example:${port}`,
      Origin: `http://evil.example:${port}`,
      ...upgrade,
    }),
  ).toBe(403);
  expect(await statusOf(port, "/api/ws", { Host: `127.0.0.1:${port}`, ...upgrade })).toBe(101);
});
