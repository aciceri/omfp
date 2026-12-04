/** The flavor's `https://` and `http://` reads (`web.ts`) against a local server. */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Context } from "../../../daemon/src/workspace/api.ts";
import { isPrivateAddress, WEB_DESCRIPTION, WebReader, web } from "../../src/web.ts";

const ARTICLE = `<!doctype html><html><head><title>Site · Release notes</title></head><body>
<nav><a href="/">Home</a> <a href="/about">About</a></nav>
<article><h1>Release notes</h1>
<p>This release makes the parser faster on large inputs and fixes the crash on empty files reported last week.</p>
<p>Read the <a href="/docs/parser">parser docs</a> for the details of the new options, and the migration guide.</p>
<p>Thanks to everyone who reported issues and sent patches during this cycle; the next release is due next month.</p>
<script>alert("no")</script>
</article><footer>© Site</footer></body></html>`;

/** Requests the server answered, by path. */
const hits = new Map<string, number>();
let server: Bun.Server<undefined>;
let base: string;

beforeAll(() => {
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const { pathname } = new URL(request.url);
      hits.set(pathname, (hits.get(pathname) ?? 0) + 1);
      switch (pathname) {
        case "/article":
          return new Response(ARTICLE, { headers: { "content-type": "text/html; charset=utf-8" } });
        case "/json":
          return Response.json({ a: 1 });
        case "/notes.md":
          return new Response("# Notes\n\n- one", { headers: { "content-type": "text/markdown" } });
        case "/plain":
          return new Response("just text", { headers: { "content-type": "text/plain" } });
        case "/image":
          return new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "image/png" } });
        case "/big":
          return new Response("x".repeat(100), { headers: { "content-type": "text/plain" } });
        case "/hop":
          return new Response(null, { status: 302, headers: { location: "/plain" } });
        case "/loop":
          return new Response(null, { status: 302, headers: { location: "/loop" } });
        case "/agent":
          return new Response(request.headers.get("user-agent") ?? "", { headers: { "content-type": "text/plain" } });
        default:
          return new Response("gone", { status: 404, statusText: "Not Found" });
      }
    },
  });
  base = `http://127.0.0.1:${server.port}`;
});

afterAll(() => server.stop(true));

describe("web reads", () => {
  // spec: DMN-1221
  test("an HTML page is its article as Markdown under its title and address, links absolute, no scripts", async () => {
    const { text, contentType } = await new WebReader().read(`${base}/article`);
    expect(contentType).toBe("text/markdown");
    expect(text).toStartWith(`# Site · Release notes\n\n${base}/article\n\nThis release`);
    expect(text).toContain("This release makes the parser faster");
    expect(text).toContain(`[parser docs](${base}/docs/parser)`);
    expect(text).not.toContain("alert");
    expect(text).not.toContain("About");
    // Without Readability, the whole page.
    const whole = await new WebReader({ readability: false }).read(`${base}/article`);
    expect(whole.text).toStartWith(`# Site · Release notes\n\n${base}/article`);
    expect(whole.text).toContain(`[About](${base}/about)`);
  });

  // spec: DMN-1221
  test("JSON, Markdown and text come as they are; other types are refused with theirs", async () => {
    const reader = new WebReader();
    expect(await reader.read(`${base}/json`)).toEqual({ text: '{"a":1}', contentType: "application/json" });
    expect(await reader.read(`${base}/notes.md`)).toEqual({ text: "# Notes\n\n- one", contentType: "text/markdown" });
    expect(await reader.read(`${base}/plain`)).toEqual({ text: "just text", contentType: "text/plain" });
    await expect(reader.read(`${base}/image`)).rejects.toThrow(`${base}/image is image/png (3 bytes), not text`);
    await expect(reader.read(`${base}/missing`)).rejects.toThrow(`${base}/missing answered 404 Not Found`);
  });

  // spec: DMN-1221
  test("redirects are followed up to maxRedirects; bodies are cut at maxBytes; the user agent is the option's", async () => {
    expect((await new WebReader().read(`${base}/hop`)).text).toBe("just text");
    await expect(new WebReader({ maxRedirects: 3 }).read(`${base}/loop`)).rejects.toThrow(
      `${base}/loop: more than 3 redirects`,
    );
    expect((await new WebReader({ maxBytes: 10 }).read(`${base}/big`)).text).toBe(
      `${"x".repeat(10)}\n\n[cut at 10 bytes]`,
    );
    expect((await new WebReader({ userAgent: "tester/1" }).read(`${base}/agent`)).text).toBe("tester/1");
  });

  // spec: DMN-1221
  test("a page read lately is kept for paging until cacheTtlMs; cacheSize 0 keeps none", async () => {
    let now = 0;
    const reader = new WebReader({ cacheTtlMs: 1000 }, () => now);
    const before = hits.get("/plain") ?? 0;
    await reader.read(`${base}/plain`);
    now = 999;
    await reader.read(`${base}/plain`);
    expect(hits.get("/plain")).toBe(before + 1);
    now = 1000;
    await reader.read(`${base}/plain`);
    expect(hits.get("/plain")).toBe(before + 2);
    const none = new WebReader({ cacheSize: 0 }, () => now);
    await none.read(`${base}/plain`);
    await none.read(`${base}/plain`);
    expect(hits.get("/plain")).toBe(before + 4);
  });

  // spec: DMN-1221
  test("loopback and private addresses are read by default; `private: false` refuses them, after a redirect too", async () => {
    expect((await new WebReader().read(`${base}/plain`)).text).toBe("just text");
    const closed = new WebReader({ private: false });
    await expect(closed.read(`${base}/plain`)).rejects.toThrow(
      `${base}/plain is a private address (127.0.0.1); this workspace's web reads refuse those`,
    );
    await expect(closed.read(`http://localhost:${server.port}/plain`)).rejects.toThrow("is a private address");
    // The URL parser writes an IPv4-mapped address in hex (`[::ffff:7f00:1]`): it is still the loopback.
    for (const host of ["[::ffff:127.0.0.1]", "[0:0:0:0:0:ffff:7f00:1]", "[::ffff:a00:1]"]) {
      await expect(closed.read(`http://${host}:${server.port}/plain`)).rejects.toThrow("is a private address");
    }
    for (const address of ["10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.1.1", "100.64.0.1", "0.0.0.0"]) {
      expect([address, isPrivateAddress(address)]).toEqual([address, true]);
    }
    const mapped = [
      "::ffff:127.0.0.1",
      "::ffff:7f00:1",
      "0:0:0:0:0:FFFF:c0a8:101",
      "::ffff:a9fe:101",
      "64:ff9b::a00:1",
    ];
    for (const address of [
      "::1",
      "::",
      "0:0:0:0:0:0:0:1",
      "fd00::1",
      "fc00::1",
      "fe80::1%eth0",
      "febf::1",
      ...mapped,
    ]) {
      expect([address, isPrivateAddress(address)]).toEqual([address, true]);
    }
    const publicMapped = ["::ffff:1.1.1.1", "::ffff:808:808", "64:ff9b::808:808"];
    for (const address of ["8.8.8.8", "172.32.0.1", "100.128.0.1", "2606:4700::1111", "fec0::1", ...publicMapped]) {
      expect([address, isPrivateAddress(address)]).toEqual([address, false]);
    }
  });

  // spec: DMN-1219
  test("the plugin declares https:// and http:// for agents' read", async () => {
    const declared = new Map<
      string,
      { description: string; read: (uri: string, call: { signal: AbortSignal }) => unknown }
    >();
    const ctx = { agents: { uri: (scheme: string, definition: never) => declared.set(scheme, definition) } };
    web(ctx as unknown as Context, {});
    expect([...declared.keys()]).toEqual(["https", "http"]);
    expect(declared.get("http")?.description).toBe(WEB_DESCRIPTION);
    expect(await declared.get("http")?.read(`${base}/plain`, { signal: new AbortController().signal })).toEqual({
      text: "just text",
      contentType: "text/plain",
    });
  });
});
