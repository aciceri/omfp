/**
 * ZIP archives for the archive reader: the members of the central directory (ZIP64 included) and the bytes of one
 * member, stored or deflated, read from the file at their offsets (the archive is never read whole). Encrypted
 * members, other compression methods and members whose bytes fall short of their size or fail their CRC-32 are
 * refused, naming them. A read stops once its signal aborts, also amid a long central directory.
 */

import type { FileHandle } from "node:fs/promises";
import { open } from "node:fs/promises";
import { crc32, inflateRawSync } from "node:zlib";
import { reasonOf } from "./common.ts";
import { type ArchiveMember, memberPath } from "./tar.ts";

/** A member of the central directory, with what reading it needs. */
interface ZipEntry extends ArchiveMember {
  method: number;
  flags: number;
  compressedSize: number;
  headerOffset: number;
  /** The CRC-32 of the member's bytes. */
  crc: number;
}

const EOCD = 0x06054b50;
const ZIP64_EOCD = 0x06064b50;
const ZIP64_LOCATOR = 0x07064b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;
/** The end of central directory record, without its comment. */
const EOCD_SIZE = 22;
/** The longest comment the end record may have. */
const MAX_COMMENT = 0xffff;

/** Reads `length` bytes at `position`. */
async function readAt(file: FileHandle, position: number, length: number): Promise<Buffer> {
  const buffer = Buffer.alloc(length);
  const { bytesRead } = await file.read(buffer, 0, length, position);
  if (bytesRead < length) throw new Error("the zip archive is cut short");
  return buffer;
}

/** The characters of CP437's bytes 0x80-0xFF (the lower half is ASCII). */
const CP437_HIGH =
  "ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀" +
  "αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■\u00a0";

/** `bytes` decoded as CP437, the encoding of zip names without the UTF-8 flag. */
function cp437(bytes: Uint8Array): string {
  let text = "";
  for (const byte of bytes) text += byte < 0x80 ? String.fromCharCode(byte) : CP437_HIGH[byte - 0x80];
  return text;
}

/** The members of the zip archive at `path`. */
export async function zipMembers(path: string, signal: AbortSignal): Promise<ArchiveMember[]> {
  if (signal.aborted) throw reasonOf(signal);
  const file = await open(path, "r");
  try {
    const entries = await centralDirectory(file, signal);
    return entries.map(({ name, size, mtime, directory }) => ({ name, size, mtime, directory }));
  } finally {
    await file.close();
  }
}

/**
 * The bytes of the member at `name` (`memberPath`) of the zip archive at `path`, `undefined` without it; over
 * `maxBytes` throws.
 */
export async function zipMember(
  path: string,
  name: string,
  maxBytes: number,
  signal: AbortSignal,
): Promise<Uint8Array | undefined> {
  if (signal.aborted) throw reasonOf(signal);
  const file = await open(path, "r");
  try {
    const entry = (await centralDirectory(file, signal)).find(
      (member) => memberPath(member.name) === name && !member.directory,
    );
    if (entry === undefined) return undefined;
    if (entry.size > maxBytes)
      throw new Error(`member ${name} is ${entry.size} bytes, over ${maxBytes} (maxMemberBytes)`);
    if ((entry.flags & 1) !== 0) throw new Error(`member ${name} is encrypted`);
    const header = await readAt(file, entry.headerOffset, 30);
    if (header.readUInt32LE(0) !== LOCAL) throw new Error(`member ${name} has no local header where it should`);
    const start = entry.headerOffset + 30 + header.readUInt16LE(26) + header.readUInt16LE(28);
    const data = await readAt(file, start, entry.compressedSize);
    if (signal.aborted) throw reasonOf(signal);
    let bytes: Uint8Array;
    if (entry.method === 0) bytes = data;
    else if (entry.method === 8) bytes = inflateRawSync(data, { maxOutputLength: Math.max(1, maxBytes) });
    else {
      throw new Error(
        `member ${name} uses compression method ${entry.method}; only stored and deflated members are read`,
      );
    }
    if (bytes.length !== entry.size) {
      throw new Error(`member ${name} holds ${bytes.length} bytes of its ${entry.size}: the archive is damaged`);
    }
    if (crc32(bytes) !== entry.crc) throw new Error(`member ${name} fails its CRC-32 check: the archive is damaged`);
    return bytes;
  } finally {
    await file.close();
  }
}

/** Central directory entries parsed between two checks of the signal (which lets its timers fire). */
const ENTRIES_PER_TURN = 4096;

/** Every entry of the central directory of `file`. */
async function centralDirectory(file: FileHandle, signal: AbortSignal): Promise<ZipEntry[]> {
  const { size } = await file.stat();
  const tailLength = Math.min(size, EOCD_SIZE + MAX_COMMENT);
  const tail = await readAt(file, size - tailLength, tailLength);
  // Searched backward from the end: a candidate counts when its comment reaches the end of the file and its central
  // directory ends where it starts (or a zip64 locator precedes it), so a signature inside the comment is skipped. An
  // archive with data before it (a launcher, an executable jar) shifts every offset by that data's length: then the
  // plausible candidate nearest the end is taken, and its directory's distance to it is the shift.
  let end = -1;
  let plausible = -1;
  for (let at = tail.length - EOCD_SIZE; at >= 0; at--) {
    if (tail.readUInt32LE(at) !== EOCD || at + EOCD_SIZE + tail.readUInt16LE(at + 20) !== tail.length) continue;
    const position = size - tailLength + at;
    const zip64 = at >= 20 && tail.readUInt32LE(at - 20) === ZIP64_LOCATOR;
    if (zip64 || tail.readUInt32LE(at + 16) + tail.readUInt32LE(at + 12) === position) {
      end = at;
      break;
    }
    if (plausible < 0) plausible = at;
  }
  if (end < 0) end = plausible;
  if (end < 0) throw new Error("not a zip archive (no end of central directory)");
  let count = tail.readUInt16LE(end + 10);
  let directorySize = tail.readUInt32LE(end + 12);
  let directoryOffset = tail.readUInt32LE(end + 16);
  const locator = end - 20;
  if (locator >= 0 && tail.readUInt32LE(locator) === ZIP64_LOCATOR) {
    const record = await readAt(file, Number(tail.readBigUInt64LE(locator + 8)), 56);
    if (record.readUInt32LE(0) !== ZIP64_EOCD) throw new Error("the zip64 end of central directory is missing");
    count = Number(record.readBigUInt64LE(32));
    directorySize = Number(record.readBigUInt64LE(40));
    directoryOffset = Number(record.readBigUInt64LE(48));
  }
  // The bytes before the archive, which its offsets leave out (0 for a plain archive; a zip64 one is taken as plain).
  const zip64 = locator >= 0 && tail.readUInt32LE(locator) === ZIP64_LOCATOR;
  const shift = zip64 ? 0 : Math.max(0, size - tailLength + end - (directoryOffset + directorySize));
  const directory = await readAt(file, directoryOffset + shift, directorySize);
  const entries: ZipEntry[] = [];
  let at = 0;
  for (let index = 0; index < count; index++) {
    if (index % ENTRIES_PER_TURN === ENTRIES_PER_TURN - 1) {
      await new Promise((resolve) => setImmediate(resolve));
      if (signal.aborted) throw reasonOf(signal);
    }
    if (directory.readUInt32LE(at) !== CENTRAL) throw new Error("the zip central directory is damaged");
    const flags = directory.readUInt16LE(at + 8);
    const method = directory.readUInt16LE(at + 10);
    const time = directory.readUInt16LE(at + 12);
    const date = directory.readUInt16LE(at + 14);
    const crc = directory.readUInt32LE(at + 16);
    let compressedSize = directory.readUInt32LE(at + 20);
    let size = directory.readUInt32LE(at + 24);
    const nameLength = directory.readUInt16LE(at + 28);
    const extraLength = directory.readUInt16LE(at + 30);
    const commentLength = directory.readUInt16LE(at + 32);
    let headerOffset = directory.readUInt32LE(at + 42);
    const nameBytes = directory.subarray(at + 46, at + 46 + nameLength);
    // Bit 11: UTF-8 names; others are CP437.
    const name = (flags & 0x800) !== 0 ? nameBytes.toString("utf8") : cp437(nameBytes);
    const extra = directory.subarray(at + 46 + nameLength, at + 46 + nameLength + extraLength);
    for (let field = 0; field + 4 <= extra.length; ) {
      const id = extra.readUInt16LE(field);
      const length = extra.readUInt16LE(field + 2);
      if (id === 0x0001) {
        let value = field + 4;
        const next = () => {
          const read = Number(extra.readBigUInt64LE(value));
          value += 8;
          return read;
        };
        if (size === 0xffffffff) size = next();
        if (compressedSize === 0xffffffff) compressedSize = next();
        if (headerOffset === 0xffffffff) headerOffset = next();
      }
      field += 4 + length;
    }
    const mtime = new Date(
      1980 + (date >> 9),
      ((date >> 5) & 0xf) - 1,
      date & 0x1f,
      time >> 11,
      (time >> 5) & 0x3f,
      (time & 0x1f) * 2,
    );
    entries.push({
      name,
      size,
      mtime,
      directory: name.endsWith("/"),
      method,
      flags,
      compressedSize,
      headerOffset: headerOffset + shift,
      crc,
    });
    at += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}
