/**
 * Raw workspace files (DMN-250..DMN-1473, DMN-314): `GET <fileBase>/<workspaceId>/<path>` serves the bytes of a
 * workspace file for `<video>`, `<audio>`, `<img>` and `fetch`, which cannot carry the token in a header. The path is
 * resolved as `workspaces.read_file` resolves it, an absolute path outside the folder included (after one more `/`);
 * every failure — a wrong key, an unknown workspace, a relative path leaving the folder, a missing file, a folder — is
 * the same `404`. `?rev=base` serves the first claiming provider's snapshot (DMN-1473).
 */

import { open, stat } from "node:fs/promises";
import type { BaseData } from "../../workspace/vcs.ts";
import { checkReadable, extension, imageMime, locate } from "./files.ts";

/** Bytes read to tell a file's type when its extension does not. */
const SNIFF = 512;

const BY_EXTENSION: Record<string, string> = {
  mp4: "video/mp4",
  m4v: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  mkv: "video/x-matroska",
  ogv: "video/ogg",
  mp3: "audio/mpeg",
  ogg: "audio/ogg",
  oga: "audio/ogg",
  opus: "audio/ogg",
  wav: "audio/wav",
  flac: "audio/flac",
  m4a: "audio/mp4",
  aac: "audio/aac",
  pdf: "application/pdf",
  json: "application/json",
  wasm: "application/wasm",
  csv: "text/csv; charset=utf-8",
};

const MAGIC: [number, string, string][] = [
  [0, "%PDF-", "application/pdf"],
  [0, "\x89PNG\r\n\x1a\n", "image/png"],
  [0, "\xff\xd8\xff", "image/jpeg"],
  [0, "GIF87a", "image/gif"],
  [0, "GIF89a", "image/gif"],
  [8, "WEBP", "image/webp"],
  [8, "WAVE", "audio/wav"],
  [0, "OggS", "audio/ogg"],
  [0, "fLaC", "audio/flac"],
  [0, "ID3", "audio/mpeg"],
  [4, "ftyp", "video/mp4"],
  [0, "\x1a\x45\xdf\xa3", "video/webm"],
];

/** A raw file's `Content-Type` (DMN-251): by extension, else by its first bytes, else `application/octet-stream`. */
export function contentType(path: string, start: Uint8Array): string {
  const known = imageMime(path) ?? BY_EXTENSION[extension(path)];
  if (known !== undefined) return known;
  for (const [offset, magic, type] of MAGIC) {
    if (start.length >= offset + magic.length && [...magic].every((c, i) => start[offset + i] === c.charCodeAt(0))) {
      return type;
    }
  }
  if (!start.includes(0)) {
    try {
      // A character cut at the end of the sniffed bytes still reads as text.
      new TextDecoder("utf-8", { fatal: true }).decode(start, { stream: true });
      return "text/plain; charset=utf-8";
    } catch {
      // No UTF-8: the bytes are served as bytes.
    }
  }
  return "application/octet-stream";
}

function notFound(): Response {
  return new Response(null, { status: 404, headers: { "cache-control": "no-store" } });
}

/** The headers of every file response (DMN-254), with its strong validator `tag` and whether it serves `ranges`. */
function sharedHeaders(headers: Headers, tag: string, ranges: "bytes" | "none"): void {
  headers.set("etag", tag);
  headers.set("accept-ranges", ranges);
  headers.set("cache-control", "private, no-cache");
  headers.set("x-content-type-options", "nosniff");
  headers.set("content-security-policy", "sandbox");
  headers.set("cross-origin-resource-policy", "same-origin");
}

/** What a `Range` header asks of a file of `size` bytes (DMN-252). */
type Range = { kind: "whole" } | { kind: "part"; start: number; end: number } | { kind: "unsatisfiable" };

/** One `bytes=` range: `a-b` (`b` capped), `a-` or the suffix `-n`; several or malformed ones are the whole file. */
export function parseRange(value: string, size: number): Range {
  const spec = /^bytes=(.*)$/.exec(value.trim())?.[1]?.trim();
  if (spec === undefined || spec.includes(",")) return { kind: "whole" };
  const parts = /^(\d*)\s*-\s*(\d*)$/.exec(spec);
  if (parts === null) return { kind: "whole" };
  const [, first = "", last = ""] = parts;
  if (first === "") {
    if (last === "") return { kind: "whole" };
    const suffix = Number(last);
    return suffix === 0 || size === 0
      ? { kind: "unsatisfiable" }
      : { kind: "part", start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(first);
  const end = last === "" ? undefined : Number(last);
  if (end !== undefined && end < start) return { kind: "whole" };
  if (start >= size) return { kind: "unsatisfiable" };
  return { kind: "part", start, end: Math.min(end ?? size - 1, size - 1) };
}

/** Whether the client's copy is current (DMN-253). */
function notModified(request: Request, tag: string, mtimeMs: number): boolean {
  const tags = request.headers.get("if-none-match");
  if (tags !== null) {
    return tags
      .split(",")
      .map((candidate) => candidate.trim())
      .some((candidate) => candidate === "*" || candidate.replace(/^W\//, "") === tag);
  }
  const since = Date.parse(request.headers.get("if-modified-since") ?? "");
  return !Number.isNaN(since) && Math.floor(mtimeMs / 1000) <= Math.floor(since / 1000);
}

/** Whether a `Range` applies: always without `If-Range`, else only when it names the current tag or date. */
function ifRangeHolds(request: Request, tag: string, lastModified: string): boolean {
  const value = request.headers.get("if-range");
  if (value === null) return true;
  return value.startsWith('"') ? value === tag : value === lastModified;
}

/** A snapshot already hashed by the host, whose contents can now be streamed (or released unused). */
export interface RawBase extends BaseData {
  stream(): ReadableStream<Uint8Array>;
  close(): void;
}

/** Whole base bytes with their SHA-1 as a strong validator; no ranges (DMN-1473). */
function respondBase(request: Request, shown: string, base: RawBase): Response {
  const tag = `"${base.hash}"`;
  const current = (request.headers.get("if-none-match") ?? "").split(",").some((named) => named.trim() === tag);
  const headers = new Headers({ "content-type": contentType(shown, base.start) });
  sharedHeaders(headers, tag, "none");
  if (current || request.method === "HEAD") {
    base.close();
    return new Response(null, { status: current ? 304 : 200, headers });
  }
  return new Response(base.stream(), { status: 200, headers });
}

interface RawWorkspace {
  folder: string;
  base(full: string, keep: number): Promise<RawBase | undefined>;
}

/** Answers a request of `<fileBase>/<rest>` for the resolved workspace. */
export async function serveRaw(
  request: Request,
  rest: string,
  workspaceOf: (workspaceId: string) => RawWorkspace | undefined,
): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") return new Response(null, { status: 405 });
  const slash = rest.indexOf("/");
  if (slash < 0) return notFound();
  const workspace = workspaceOf(rest.slice(0, slash));
  if (workspace === undefined) return notFound();
  let path: string;
  try {
    path = decodeURIComponent(rest.slice(slash + 1));
  } catch {
    return notFound();
  }
  try {
    const located = await locate(workspace.folder, path);
    if (new URL(request.url).searchParams.getAll("rev").includes("base")) {
      const base = await workspace.base(located.full, SNIFF);
      return base === undefined ? notFound() : respondBase(request, located.shown, base);
    }
    await checkReadable(located.full, path);
    return await respondFile(request, located.full, located.shown);
  } catch {
    return notFound();
  }
}

/** `304`, `206`, `416` or `200` for a file on disk (DMN-252, DMN-253), streamed, never held whole. */
async function respondFile(request: Request, full: string, shown: string): Promise<Response> {
  const info = await stat(full, { bigint: true });
  const size = Number(info.size);
  const mtimeMs = Number(info.mtimeMs);
  const tag = `"${info.size.toString(16)}-${info.mtimeNs.toString(16)}"`;
  const lastModified = new Date(mtimeMs).toUTCString();
  const handle = await open(full, "r");
  const start = new Uint8Array(Math.min(SNIFF, size));
  try {
    await handle.read(start, 0, start.length, 0);
  } finally {
    await handle.close();
  }
  const headers = new Headers({ "last-modified": lastModified });
  sharedHeaders(headers, tag, "bytes");
  if (notModified(request, tag, mtimeMs)) return new Response(null, { status: 304, headers });
  const rangeHeader = request.headers.get("range");
  const range: Range =
    rangeHeader !== null && ifRangeHolds(request, tag, lastModified)
      ? parseRange(rangeHeader, size)
      : { kind: "whole" };
  if (range.kind === "unsatisfiable") {
    headers.set("content-range", `bytes */${size}`);
    return new Response(null, { status: 416, headers });
  }
  const type = contentType(shown, start);
  headers.set("content-type", type);
  const file = Bun.file(full);
  const head = request.method === "HEAD";
  if (range.kind === "part") {
    headers.set("content-range", `bytes ${range.start}-${range.end}/${size}`);
    headers.set("content-length", String(range.end - range.start + 1));
    return new Response(head ? null : file.slice(range.start, range.end + 1, type), { status: 206, headers });
  }
  headers.set("content-length", String(size));
  return new Response(head ? null : file.slice(0, size, type), { status: 200, headers });
}
