/**
 * tar archives for the archive reader, plain, gzip- or zstd-compressed: their members (ustar, GNU long names and
 * link targets, pax paths, link targets and sizes; hard and symbolic links read their targets) and the bytes of one
 * member, read as a stream (decompressed on the way, never held whole) that stops once the member is found, or when
 * the read is aborted.
 */

import { createReadStream } from "node:fs";
import { posix } from "node:path";
import type { Readable } from "node:stream";
import { createGunzip, createZstdDecompress } from "node:zlib";
import { reasonOf } from "./common.ts";

/** A member of an archive. */
export interface ArchiveMember {
  /** Its path inside the archive (`dir/file.txt`; folders end with `/`). */
  name: string;
  /** Its size in bytes, uncompressed. */
  size: number;
  mtime: Date;
  directory: boolean;
  /** A tar link: its target as stored, and whether it is a hard link (else symbolic). */
  link?: { target: string; hard: boolean };
  /** A sparse tar member (GNU `S` or pax `GNU.sparse.*`): its `size` is the logical one, its bytes are not read. */
  sparse?: true;
}

/** How a tar file is compressed. */
export type TarCompression = "none" | "gzip" | "zstd";

const BLOCK = 512;

/** A member's path without the `./` or `/` it may start with, as selectors name it. */
export function memberPath(name: string): string {
  return name.replace(/^(?:\.?\/)+/, "");
}

/** The stream of the tar file at `path`, decompressed; destroying it closes the file too. */
function tarStream(path: string, compression: TarCompression): Readable {
  const file = createReadStream(path);
  if (compression === "none") return file;
  const decompress = compression === "gzip" ? createGunzip() : createZstdDecompress();
  file.on("error", (error) => decompress.destroy(error));
  decompress.once("close", () => file.destroy());
  return file.pipe(decompress);
}

/** Bytes pulled from a stream on demand. */
class Bytes {
  private readonly chunks: AsyncIterator<Buffer>;
  private buffer: Buffer = Buffer.alloc(0);

  constructor(stream: Readable) {
    this.chunks = stream[Symbol.asyncIterator]();
  }

  /** The next `length` bytes; fewer only at the end of the stream. */
  async take(length: number): Promise<Buffer> {
    while (this.buffer.length < length) {
      const next = await this.chunks.next();
      if (next.done === true) break;
      this.buffer = this.buffer.length === 0 ? next.value : Buffer.concat([this.buffer, next.value]);
    }
    const taken = this.buffer.subarray(0, length);
    this.buffer = this.buffer.subarray(taken.length);
    return taken;
  }

  /** Skips `length` bytes without keeping them. */
  async skip(length: number): Promise<void> {
    let left = length;
    while (left > 0) {
      if (this.buffer.length === 0) {
        const next = await this.chunks.next();
        if (next.done === true) return;
        this.buffer = next.value;
      }
      const skipped = Math.min(left, this.buffer.length);
      this.buffer = this.buffer.subarray(skipped);
      left -= skipped;
    }
  }
}

/** A NUL-terminated field of a header as text. */
function field(header: Buffer, start: number, length: number): string {
  const bytes = header.subarray(start, start + length);
  const end = bytes.indexOf(0);
  return bytes.subarray(0, end < 0 ? bytes.length : end).toString("utf8");
}

/**
 * Throws unless `header`'s checksum field matches its bytes (the field itself counted as spaces), summed unsigned as
 * POSIX says or signed as some old tars did.
 */
function checkChecksum(header: Buffer): void {
  let unsigned = 0;
  let signed = 0;
  for (let at = 0; at < BLOCK; at++) {
    const byte = at >= 148 && at < 156 ? 0x20 : (header[at] ?? 0);
    unsigned += byte;
    signed += byte > 127 ? byte - 256 : byte;
  }
  const stored = numberField(header, 148, 8);
  if (stored !== unsigned && stored !== signed) throw new Error("the archive is damaged: a header fails its checksum");
}

/** A numeric field: octal text, or base-256 when its first byte has the high bit (GNU, for large values). */
function numberField(header: Buffer, start: number, length: number): number {
  if ((header[start] ?? 0) & 0x80) {
    let value = 0;
    for (let at = start + 1; at < start + length; at++) value = value * 256 + (header[at] ?? 0);
    return value;
  }
  const text = field(header, start, length).trim();
  return text === "" ? 0 : Number.parseInt(text, 8);
}

/** The records of a pax extended header (`<length> <key>=<value>\n`). */
function paxRecords(data: Buffer): Map<string, string> {
  const records = new Map<string, string>();
  let at = 0;
  while (at < data.length) {
    const space = data.indexOf(0x20, at);
    if (space < 0) break;
    const length = Number.parseInt(data.subarray(at, space).toString("utf8"), 10);
    if (!Number.isFinite(length) || length <= 0) break;
    const record = data.subarray(space + 1, at + length - 1).toString("utf8");
    const equals = record.indexOf("=");
    if (equals > 0) records.set(record.slice(0, equals), record.slice(equals + 1));
    at += length;
  }
  return records;
}

/**
 * Walks the members of the tar file at `path`; `visit` gets each and answers whether to take its bytes, which go to
 * it as `data`, and whether to stop there. Aborting `signal` stops the walk.
 */
async function walk(
  path: string,
  compression: TarCompression,
  signal: AbortSignal,
  visit: (member: ArchiveMember, data?: Buffer) => "skip" | "take" | "stop",
): Promise<void> {
  if (signal.aborted) throw reasonOf(signal);
  const stream = tarStream(path, compression);
  const stop = () => stream.destroy(reasonOf(signal));
  signal.addEventListener("abort", stop, { once: true });
  const bytes = new Bytes(stream);
  let longName: string | undefined;
  let longLink: string | undefined;
  // pax attributes: global ones (`g`) hold for every later member, a member's own (`x`) over them; an empty value
  // removes an attribute.
  const global = new Map<string, string>();
  let local = new Map<string, string>();
  try {
    for (;;) {
      const header = await bytes.take(BLOCK);
      if (header.length < BLOCK || header.every((byte) => byte === 0)) return;
      checkChecksum(header);
      const type = String.fromCharCode(header[156] ?? 0x30);
      let size = numberField(header, 124, 12);
      const padded = Math.ceil(size / BLOCK) * BLOCK;
      if (type === "L" || type === "K" || type === "x" || type === "g") {
        const data = await bytes.take(padded);
        if (type === "L") longName = field(data, 0, size);
        else if (type === "K") longLink = field(data, 0, size);
        else if (type === "x") local = paxRecords(data.subarray(0, size));
        else for (const [key, value] of paxRecords(data.subarray(0, size))) global.set(key, value);
        continue;
      }
      // A GNU sparse header may go on in extension blocks before the data, each saying whether another follows.
      for (let extended = type === "S" && header[482] === 1; extended; ) {
        const extension = await bytes.take(BLOCK);
        if (extension.length < BLOCK) throw new Error("the archive is truncated in a sparse header");
        extended = extension[504] === 1;
      }
      const pax = new Map([...global, ...local]);
      for (const [key, value] of pax) if (value === "") pax.delete(key);
      local = new Map();
      // Only POSIX ustar headers have a name prefix there; GNU ones keep times and sparse data at those offsets.
      const posixHeader = header.subarray(257, 263).toString("latin1") === "ustar\0";
      const prefix = posixHeader ? field(header, 345, 155) : "";
      const name =
        pax.get("GNU.sparse.name") ??
        pax.get("path") ??
        longName ??
        (prefix === "" ? "" : `${prefix}/`) + field(header, 0, 100);
      const paxSize = pax.get("size");
      if (paxSize !== undefined) size = Number(paxSize);
      // A sparse member stores its data packed, holes left out: only its logical size is shown.
      const sparseSize =
        type === "S"
          ? numberField(header, 483, 12)
          : [...pax.keys()].some((key) => key.startsWith("GNU.sparse."))
            ? Number(pax.get("GNU.sparse.realsize") ?? pax.get("GNU.sparse.size") ?? 0)
            : undefined;
      const mtime = new Date(Number(pax.get("mtime") ?? numberField(header, 136, 12)) * 1000);
      longName = undefined;
      const directory = type === "5" || name.endsWith("/");
      const linkTarget = pax.get("linkpath") ?? longLink ?? field(header, 157, 100);
      longLink = undefined;
      const member: ArchiveMember = {
        name: directory && !name.endsWith("/") ? `${name}/` : name,
        size: sparseSize ?? (type === "0" || type === "\0" || type === "7" ? size : 0),
        mtime,
        directory,
        ...(type === "1" || type === "2" ? { link: { target: linkTarget, hard: type === "1" } } : {}),
        ...(sparseSize === undefined ? {} : { sparse: true as const }),
      };
      const dataLength = Math.ceil(size / BLOCK) * BLOCK;
      const action = visit(member);
      if (action === "take") {
        const data = await bytes.take(dataLength);
        if (data.length < size) throw new Error(`member ${member.name} is cut short: the archive is truncated`);
        if (visit(member, data.subarray(0, size)) === "stop") return;
      } else if (action === "stop") {
        return;
      } else {
        await bytes.skip(dataLength);
      }
    }
  } catch (error) {
    throw signal.aborted ? reasonOf(signal) : error;
  } finally {
    signal.removeEventListener("abort", stop);
    stream.destroy();
  }
}

/** The members of the tar file at `path`. */
export async function tarMembers(
  path: string,
  compression: TarCompression,
  signal: AbortSignal,
): Promise<ArchiveMember[]> {
  const members: ArchiveMember[] = [];
  await walk(path, compression, signal, (member) => {
    members.push(member);
    return "skip";
  });
  return members;
}

/** The most links one read follows. */
const MAX_LINKS = 8;

/** The path `link` of member `name` points to inside the archive (`memberPath` form); throws for one leaving it. */
function linkedPath(name: string, link: { target: string; hard: boolean }): string {
  const { target, hard } = link;
  if (hard) return memberPath(target);
  const resolved = posix.normalize(posix.join(posix.dirname(memberPath(name)), target));
  if (target.startsWith("/") || resolved === ".." || resolved.startsWith("../")) {
    throw new Error(`member ${name} is a symbolic link to ${target}, outside the archive`);
  }
  return resolved;
}

/**
 * The bytes of the member at `name` (`memberPath`) of the tar file at `path`, a link's target's for a link,
 * `undefined` without it; over `maxBytes` throws.
 */
export async function tarMember(
  path: string,
  compression: TarCompression,
  name: string,
  maxBytes: number,
  signal: AbortSignal,
): Promise<Uint8Array | undefined> {
  let wanted = name;
  for (let hops = 0; hops <= MAX_LINKS; hops++) {
    let found: Uint8Array | undefined;
    let next: string | undefined;
    await walk(path, compression, signal, (member, data) => {
      if (member.directory || memberPath(member.name) !== wanted) return "skip";
      if (member.link !== undefined) {
        next = linkedPath(member.name, member.link);
        return "stop";
      }
      if (member.sparse === true) {
        throw new Error(`member ${wanted} is a sparse file, which this reader does not read; extract it with tar`);
      }
      if (data !== undefined) {
        found = data;
        return "stop";
      }
      if (member.size > maxBytes) {
        throw new Error(`member ${wanted} is ${member.size} bytes, over ${maxBytes} (maxMemberBytes)`);
      }
      return "take";
    });
    if (next === undefined) return found;
    wanted = next;
  }
  throw new Error(`member ${name} is a chain of more than ${MAX_LINKS} links`);
}
