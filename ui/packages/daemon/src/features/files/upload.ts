/**
 * Files a window gives an agent (DMN-2093): `PUT <fileBase>/<workspaceId>?name=<name>` keeps the body, whatever it is,
 * as `<data>/uploads/<random>/<name>` and answers its absolute `path`, which the message then names. The body is
 * streamed to the disk, so a large archive never sits in memory, and an upload that fails leaves nothing behind. Only
 * `PUT` is taken: another site's page cannot send one without a preflight, which the daemon does not answer.
 */

import { randomUUID } from "node:crypto";
import { mkdir, open, rm } from "node:fs/promises";
import { extname, join } from "node:path";

/** The largest file taken; `Bun.serve` refuses larger bodies itself. */
export const MAX_UPLOAD_BYTES = 2 * 1024 ** 3;
/** How long an upload may stall, in seconds: a phone's connection pauses longer than Bun's default of 10. */
export const UPLOAD_IDLE_S = 120;
/** File systems hold names of up to 255 bytes. */
const MAX_NAME_BYTES = 200;

const bytes = (text: string) => Buffer.byteLength(text);

/** `text` cut to at most `limit` bytes of UTF-8, between characters. */
function cut(text: string, limit: number): string {
  let kept = "";
  let size = 0;
  for (const character of text) {
    size += bytes(character);
    if (size > limit) break;
    kept += character;
  }
  return kept;
}

/**
 * The name a file is kept under: one path segment without quotes, control or invisible characters, so that it reads
 * back from a quoted path on one line; a long one is cut before its extension. `undefined` when nothing is left.
 */
export function uploadName(name: string): string | undefined {
  const plain = name.replace(/[/\\"\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "_").trim();
  if (/^\.*$/.test(plain)) return undefined;
  if (bytes(plain) <= MAX_NAME_BYTES) return plain;
  const extension = cut(extname(plain), MAX_NAME_BYTES / 4);
  return cut(plain.slice(0, plain.length - extname(plain).length), MAX_NAME_BYTES - bytes(extension)) + extension;
}

function refused(status: number, why: string): Response {
  return new Response(why, { status, headers: { "cache-control": "no-store" } });
}

class TooLarge extends Error {}

/** Keeps the body of `request` under `dataDir` and answers `201 { path, size }`. */
export async function receiveUpload(request: Request, dataDir: string, limit = MAX_UPLOAD_BYTES): Promise<Response> {
  const name = uploadName(new URL(request.url).searchParams.get("name") ?? "");
  if (name === undefined) return refused(400, "the file has no usable name");
  const tooLarge = () => refused(413, `the file is larger than ${limit / 1024 ** 2} MB`);
  const length = request.headers.get("content-length");
  if (length !== null && Number(length) > limit) return tooLarge();
  const folder = join(dataDir, "uploads", randomUUID());
  const path = join(folder, name);
  let size = 0;
  try {
    await mkdir(folder, { recursive: true, mode: 0o700 });
    const file = await open(path, "wx", 0o600);
    try {
      for await (const chunk of request.body ?? []) {
        size += chunk.byteLength;
        if (size > limit) throw new TooLarge();
        await file.appendFile(chunk);
      }
    } finally {
      await file.close();
    }
    if (length !== null && size !== Number(length)) throw new Error(`upload ended after ${size} of ${length} bytes`);
  } catch (error) {
    await rm(folder, { recursive: true, force: true });
    if (error instanceof TooLarge) return tooLarge();
    throw error;
  }
  return Response.json({ path, size }, { status: 201, headers: { "cache-control": "no-store" } });
}
