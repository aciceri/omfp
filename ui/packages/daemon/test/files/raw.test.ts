// The raw files route `<fileBase>/<workspaceId>/<path>` against a real daemon: bytes, types, ranges, validators,
// inert headers, files outside the folder, `?rev=base`, and the same `404` for every refusal.

import { afterEach, expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { WorkspaceList } from "@omfp/protocol";
import { sha1 } from "../../src/features/files/files.ts";
import { contentType, parseRange } from "../../src/features/files/raw.ts";
import { type RawSocket, removeDir, resultOf, type TestDaemon } from "../kernel/support.ts";
import { gitTestDaemon, hello, repository, writeFiles } from "./support.ts";

const running: TestDaemon[] = [];
const sockets: RawSocket[] = [];

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.close();
  for (const test of running.splice(0)) {
    await test.stop();
    removeDir(test);
  }
});

/** A daemon whose workspace `alpha` holds the repository `app`; `url(path)` is the raw URL of a file of it. */
async function setup(): Promise<{ test: TestDaemon; folder: string; base: string; url: (path: string) => string }> {
  const test = await gitTestDaemon();
  running.push(test);
  const folder = test.workspaces[0] ?? "";
  repository(join(folder, "app"), { "a.txt": "committed\n" });
  const { socket, hello: result } = await hello(test.daemon);
  sockets.push(socket);
  const { workspaces } = resultOf(await socket.request("workspaces.list", {})) as WorkspaceList;
  const id = workspaces.find((workspace) => workspace.name === "alpha")?.id ?? "";
  const base = `http://127.0.0.1:${test.daemon.port}${result.fileBase}`;
  return { test, folder, base, url: (path) => `${base}/${id}/${path}` };
}

// spec: DMN-250
// spec: DMN-254
// spec: PRT-150
test("a file's bytes are served under fileBase, inert; every refusal is the same 404", async () => {
  const { test, folder, base, url } = await setup();
  writeFiles(folder, { "notes/a b.txt": "hello\n" });
  const response = await fetch(url("notes/a%20b.txt?v=2"));
  expect(response.status).toBe(200);
  expect(await response.text()).toBe("hello\n");
  expect(Object.fromEntries(response.headers)).toMatchObject({
    "content-type": "text/plain; charset=utf-8",
    "accept-ranges": "bytes",
    "cache-control": "private, no-cache",
    "x-content-type-options": "nosniff",
    "content-security-policy": "sandbox",
    "cross-origin-resource-policy": "same-origin",
  });
  writeFileSync(join(test.dir, "secret.txt"), "s");
  const port = test.daemon.port;
  for (const missing of [
    // Not looked up in the repositories the folder holds, as read_file.
    url("a.txt"),
    url("notes/none.txt"),
    url("notes"),
    url("app%2F..%2F..%2F..%2Fsecret.txt"),
    `${base}/unknown/notes/a%20b.txt`,
    `http://127.0.0.1:${port}/files/wrongkey/x/notes/a%20b.txt`,
  ]) {
    const refused = await fetch(missing);
    expect([missing, refused.status]).toEqual([missing, 404]);
  }
  expect((await fetch(url("notes/none.txt"))).headers.get("cache-control")).toBe("no-store");
});

// spec: DMN-251
test("the type comes from the extension, else the first bytes, else octet-stream", () => {
  expect(contentType("clip.MP4", new Uint8Array())).toBe("video/mp4");
  expect(contentType("x.svg", new Uint8Array())).toBe("image/svg+xml");
  expect(contentType("x.csv", new Uint8Array())).toBe("text/csv; charset=utf-8");
  expect(contentType("doc", new TextEncoder().encode("%PDF-1.7"))).toBe("application/pdf");
  expect(contentType("pic", new Uint8Array([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10]))).toBe("image/png");
  expect(contentType("notes", new TextEncoder().encode("plain é"))).toBe("text/plain; charset=utf-8");
  expect(contentType("blob", new Uint8Array([1, 0, 2]))).toBe("application/octet-stream");
});

// spec: DMN-252
test("one byte range is 206, an unsatisfiable one 416, several or malformed ones the whole file", async () => {
  const { folder, url } = await setup();
  writeFiles(folder, { "notes/digits.txt": "0123456789" });
  const ranged = async (range: string) => {
    const response = await fetch(url("notes/digits.txt"), { headers: { range } });
    return [response.status, response.headers.get("content-range"), await response.text()];
  };
  expect(await ranged("bytes=2-4")).toEqual([206, "bytes 2-4/10", "234"]);
  expect(await ranged("bytes=7-")).toEqual([206, "bytes 7-9/10", "789"]);
  expect(await ranged("bytes=-3")).toEqual([206, "bytes 7-9/10", "789"]);
  expect(await ranged("bytes=5-100")).toEqual([206, "bytes 5-9/10", "56789"]);
  expect(await ranged("bytes=10-")).toEqual([416, "bytes */10", ""]);
  expect(await ranged("bytes=-0")).toEqual([416, "bytes */10", ""]);
  expect(await ranged("bytes=0-1,3-4")).toEqual([200, null, "0123456789"]);
  expect(await ranged("items=0-1")).toEqual([200, null, "0123456789"]);
  expect(parseRange("bytes=4-2", 10)).toEqual({ kind: "whole" });
  const head = await fetch(url("notes/digits.txt"), { method: "HEAD" });
  expect([head.status, head.headers.get("content-length"), await head.text()]).toEqual([200, "10", ""]);
});

// spec: DMN-253
test("ETag and Last-Modified make 304s, If-Range drops a stale range", async () => {
  const { folder, url } = await setup();
  writeFiles(folder, { "notes/v.txt": "version" });
  const first = await fetch(url("notes/v.txt"));
  const tag = first.headers.get("etag") ?? "";
  const modified = first.headers.get("last-modified") ?? "";
  expect(tag).toMatch(/^"[0-9a-f]+-[0-9a-f]+"$/);
  expect((await fetch(url("notes/v.txt"), { headers: { "if-none-match": tag } })).status).toBe(304);
  expect((await fetch(url("notes/v.txt"), { headers: { "if-none-match": "*" } })).status).toBe(304);
  expect((await fetch(url("notes/v.txt"), { headers: { "if-modified-since": modified } })).status).toBe(304);
  expect((await fetch(url("notes/v.txt"), { headers: { "if-none-match": '"other"' } })).status).toBe(200);
  const current = await fetch(url("notes/v.txt"), { headers: { range: "bytes=0-2", "if-range": tag } });
  expect([current.status, await current.text()]).toEqual([206, "ver"]);
  const stale = await fetch(url("notes/v.txt"), { headers: { range: "bytes=0-2", "if-range": '"stale"' } });
  expect([stale.status, await stale.text()]).toEqual([200, "version"]);
});

// spec: DMN-1473
// spec: DMN-1475
test("?rev=base serves the bytes at HEAD, even of a deleted file, with their SHA-1 as ETag", async () => {
  const { test, folder, url } = await setup();
  writeFiles(folder, { "app/a.txt": "changed\n" });
  const head = await fetch(url("app/a.txt?x=1&rev=base"));
  expect([head.status, await head.text()]).toEqual([200, "committed\n"]);
  expect(head.headers.get("etag")).toBe(`"${sha1("committed\n")}"`);
  expect(head.headers.get("accept-ranges")).toBe("none");
  expect(head.headers.get("content-security-policy")).toBe("sandbox");
  const again = await fetch(url("app/a.txt?rev=base"), { headers: { "if-none-match": `"${sha1("committed\n")}"` } });
  expect(again.status).toBe(304);
  const headers = await fetch(url("app/a.txt?rev=base"), { method: "HEAD" });
  expect([headers.status, headers.headers.get("etag"), await headers.text()]).toEqual([
    200,
    `"${sha1("committed\n")}"`,
    "",
  ]);
  rmSync(join(folder, "app/a.txt"));
  expect(await (await fetch(url("app/a.txt?rev=base"))).text()).toBe("committed\n");
  writeFiles(folder, { "app/untracked.txt": "u", "notes/plain.txt": "p" });
  expect((await fetch(url("app/untracked.txt?rev=base"))).status).toBe(404);
  expect((await fetch(url("notes/plain.txt?rev=base"))).status).toBe(404);
  // A file outside the folder, at HEAD of its own working tree.
  const elsewhere = join(test.dir, "elsewhere");
  repository(elsewhere, { "lib.ts": "old\n" });
  writeFileSync(join(elsewhere, "lib.ts"), "new\n");
  expect(await (await fetch(url(`${elsewhere}/lib.ts?rev=base`))).text()).toBe("old\n");
});

// spec: DMN-314
// spec: PRT-197
test("a file outside the folder is served by its absolute path after one more slash", async () => {
  const { test, url } = await setup();
  writeFileSync(join(test.dir, "outside", "x y.bin"), new Uint8Array([1, 0, 2, 3]));
  const path = `/${join(test.dir, "outside", "x y.bin").split("/").slice(1).map(encodeURIComponent).join("/")}`;
  const response = await fetch(url(path));
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("application/octet-stream");
  expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array([1, 0, 2, 3]));
  const part = await fetch(url(path), { headers: { range: "bytes=2-" } });
  expect([part.status, part.headers.get("content-range")]).toEqual([206, "bytes 2-3/4"]);
  expect((await fetch(url(`${path}.missing`))).status).toBe(404);
});
