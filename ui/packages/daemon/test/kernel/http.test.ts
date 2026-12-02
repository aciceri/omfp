// The kernel's HTTP side against a real daemon: the web bundle with its `index.html` fallback, `/theme.css`, the
// secret bases answering 404, and the `Origin` check of the WebSocket upgrade.

import { afterEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RawSocket, removeDir, type TestDaemon, testDaemon } from "./support.ts";

const running: TestDaemon[] = [];

afterEach(async () => {
  for (const test of running.splice(0)) {
    await test.stop();
    removeDir(test);
  }
});

/** A daemon serving a bundle with `index.html`, `assets/app.js` and `manifest.webmanifest`. */
async function withBundle(): Promise<{ test: TestDaemon; base: string }> {
  const probe = await testDaemon();
  await probe.stop();
  const web = join(probe.dir, "web");
  mkdirSync(join(web, "assets"), { recursive: true });
  writeFileSync(join(web, "index.html"), "<!doctype html><title>omfp</title>");
  writeFileSync(join(web, "assets", "app.js"), "console.log('app');");
  const test = await testDaemon({ webDir: web }, probe);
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
    expect(await page.text()).toBe("<!doctype html><title>omfp</title>");
  }
  // A path leaving the bundle never reaches the file it names.
  expect(await (await fetch(`${base}/%2e%2e/data/omfp.sqlite`)).text()).toBe("<!doctype html><title>omfp</title>");
  expect((await fetch(`${base}/widgets/key/x.js`)).status).toBe(404);
  expect((await fetch(`${base}/files/key/a.txt`)).status).toBe(404);
  const theme = await fetch(`${base}/theme.css`);
  expect(theme.headers.get("content-type")).toBe("text/css; charset=utf-8");
  expect(await theme.text()).toBe("");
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
