/**
 * Files of a workspace (DMN-089, DMN-090, DMN-310..DMN-315): reading one with its hash and its text at `HEAD` of the
 * git working tree holding it, writing one unless it changed on disk since it was read.
 *
 * Paths are relative to the workspace folder or absolute; `..` is resolved without following links. A relative path
 * may not leave the folder, while links inside it (linked folders) are followed: they are the workspace's. An absolute
 * path outside the folder is read as it is, read-only (DMN-310): the agents already read anything the user may, and
 * writes stay in the folder (DMN-313).
 */

import { createHash, randomBytes } from "node:crypto";
import { realpathSync } from "node:fs";
import {
  chmod,
  type FileHandle,
  link,
  lstat,
  open,
  readlink,
  realpath,
  rename,
  rm,
  stat,
  writeFile as writeBytes,
} from "node:fs/promises";
import { basename, dirname, isAbsolute, join, posix } from "node:path";
import type { FileContent, FileKind, FileWritten } from "@omfp/protocol";
import { topLevelFolders } from "../../kernel/workspaces.ts";
import { RpcFailure } from "../../rpc.ts";
import { type HeadBlob, headBlob, scanBlob, toplevel } from "./git.ts";

/** Text beyond this many bytes is cut at the last line end before it (DMN-089). */
export const TEXT_CAP = 2 * 1024 * 1024;
/** Images up to this many bytes carry their content (DMN-089). */
export const IMAGE_CAP = 8 * 1024 * 1024;
/** How many links a write follows to find the file it replaces. */
const MAX_LINKS = 40;

const IMAGES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  bmp: "image/bmp",
  ico: "image/x-icon",
  svg: "image/svg+xml",
};

/** The lower-case extension of `path`'s last component; `""` without one. */
export function extension(path: string): string {
  const name = basename(path);
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? "" : name.slice(dot + 1).toLowerCase();
}

/** The MIME type of an image file by its extension (case-insensitive); `undefined` for other files. */
export function imageMime(path: string): string | undefined {
  return IMAGES[extension(path)];
}

export function sha1(bytes: Uint8Array | string): string {
  return createHash("sha1").update(bytes).digest("hex");
}

const fail = {
  outside: (path: string) => new RpcFailure("bad_request", `${JSON.stringify(path)} is outside the workspace folder`),
  readOnly: (path: string) =>
    new RpcFailure(
      "bad_request",
      `${JSON.stringify(path)} is outside the workspace folder: it can be read, not written`,
    ),
  unreadable: (path: string) =>
    new RpcFailure("bad_request", `${JSON.stringify(path)} cannot be read: permission denied`),
  directory: (path: string) => new RpcFailure("bad_request", `${JSON.stringify(path)} is a directory`),
  missing: (path: string) => new RpcFailure("not_found", `no file ${JSON.stringify(path)} in the workspace`),
  noFolder: (path: string) =>
    new RpcFailure("not_found", `the folder of ${JSON.stringify(path)} does not exist (folders are not created)`),
  changed: (message: string) => new RpcFailure("conflict", message),
};

/**
 * `path` without `.` and with `..` applied to the components before it, links not followed; `undefined` when a `..`
 * goes above the start of a relative path or above `/`.
 */
function normalize(path: string): string | undefined {
  const absolute = path.startsWith("/");
  const parts: string[] = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (parts.length === 0) return undefined;
      parts.pop();
    } else {
      parts.push(part);
    }
  }
  return (absolute ? "/" : "") + parts.join("/");
}

/** Where a requested path points: a file of the folder (relative to it), or an absolute path outside it (DMN-310). */
export type Resolved = { inside: string } | { outside: string };

/**
 * The file `path` of the workspace `folder` (DMN-089, DMN-310, DMN-312): relative to the folder when inside it (an
 * absolute path inside it too), else an absolute path as it is; `bad_request` when a relative path leaves the folder,
 * or for the folder itself.
 */
export function resolve(folder: string, path: string): Resolved {
  const normalized = normalize(path);
  if (normalized === undefined) throw fail.outside(path);
  let relative = normalized;
  if (isAbsolute(path)) {
    let canonical: string | undefined;
    try {
      canonical = realpathSync(folder);
    } catch {
      // A folder that does not resolve is compared as it is written.
    }
    const inside = [folder, canonical]
      .filter((root): root is string => root !== undefined)
      .map((root) =>
        normalized === root ? "" : normalized.startsWith(`${root}/`) ? normalized.slice(root.length + 1) : undefined,
      )
      .find((found) => found !== undefined);
    if (inside === undefined) return { outside: normalized };
    relative = inside;
  }
  if (relative === "") throw fail.directory(path);
  return { inside: relative };
}

/** Where a requested file is. */
export interface Located {
  /** The file on disk. */
  full: string;
  /** The path results name: relative to the workspace folder, or absolute outside it (DMN-310). */
  shown: string;
  /** The workspace folder; `undefined` for a file outside it. */
  folder: string | undefined;
}

async function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  );
}

async function canonical(path: string): Promise<string | undefined> {
  return realpath(path).catch(() => undefined);
}

/**
 * Where the file `path` of the workspace `folder` is (DMN-089, DMN-310). A relative path the folder does not hold is
 * looked up in each top-level folder that is a git working tree (a path an agent gave relative to its repository);
 * an absolute path outside the folder is taken as it is. Other names are left to `workspaces.find_file`.
 */
export async function locate(folder: string, path: string): Promise<Located> {
  const resolved = resolve(folder, path);
  if ("outside" in resolved) return { full: resolved.outside, shown: resolved.outside, folder: undefined };
  let relative = resolved.inside;
  if (!isAbsolute(path) && !(await exists(join(folder, relative)))) {
    for (const top of topLevelFolders(folder)) {
      const candidate = `${top.name}/${relative}`;
      if (!(await exists(join(folder, candidate)))) continue;
      const tree = await toplevel(top.path);
      const own = await canonical(top.path);
      if (tree !== undefined && own !== undefined && (await canonical(tree)) === own) {
        relative = candidate;
        break;
      }
    }
  }
  return { full: join(folder, relative), shown: relative, folder };
}

/** The git working tree holding a located file, where its `HEAD` version is read (DMN-089, DMN-311). */
interface Holder {
  /** The file's nearest existing folder, which `inside` is relative to. */
  dir: string;
  /** The name results give the working tree. */
  name: string;
  /** The file's path from `dir`: its name, under the folders deleted from the working tree if any. */
  inside: string;
}

/**
 * The git working tree holding a located file, named after the workspace's top-level folder when it is that working
 * tree, else after its own folder; `undefined` outside every working tree or when git cannot tell. A file whose
 * folders were deleted is looked for from its nearest existing folder, so its `HEAD` version is still found.
 */
export async function holderOf(located: Located): Promise<Holder | undefined> {
  let dir = dirname(located.full);
  while (
    !(await stat(dir).then(
      (info) => info.isDirectory(),
      () => false,
    ))
  ) {
    if (dir === "/") return undefined;
    dir = dirname(dir);
  }
  const inside = posix.relative(dir, located.full);
  const tree = await toplevel(dir);
  const top = tree === undefined ? undefined : await canonical(tree);
  if (top === undefined) return undefined;
  const first = located.shown.split("/")[0];
  const entry = located.folder !== undefined && first !== undefined ? join(located.folder, first) : undefined;
  const name = entry !== undefined && (await canonical(entry)) === top ? basename(entry) : basename(top);
  return { dir, name, inside };
}

/** The blob of a held file at `HEAD` of its repository; `undefined` when `HEAD` does not have it. */
export function atHead(holder: Holder): Promise<HeadBlob | undefined> {
  return headBlob(holder.dir, holder.inside);
}

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

/**
 * Checks an existing file can be read: `not_found` when missing, `bad_request` for a directory or a file the daemon's
 * user may not read (DMN-315). Returns its size.
 */
export async function checkReadable(full: string, path: string): Promise<{ size: number }> {
  let handle: FileHandle;
  try {
    handle = await open(full, "r");
  } catch (error) {
    if (isMissing(error)) throw fail.missing(path);
    if ((error as NodeJS.ErrnoException).code === "EACCES") throw fail.unreadable(path);
    if ((error as NodeJS.ErrnoException).code === "EISDIR") throw fail.directory(path);
    throw error;
  }
  try {
    const info = await handle.stat();
    if (info.isDirectory()) throw fail.directory(path);
    return { size: info.size };
  } finally {
    await handle.close();
  }
}

/** What one pass over a file found. */
interface Scanned {
  size: number;
  hash: string;
  /** The first bytes, up to the `keep` of `scan`. */
  start: Uint8Array;
  /** Valid UTF-8 without NUL bytes. */
  text: boolean;
}

/** Reads the file once: its size, hash, first `keep` bytes and whether it is text, without holding all of it. */
async function scan(full: string, keep: number): Promise<Scanned> {
  const hasher = createHash("sha1");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const kept: Uint8Array[] = [];
  let keptSize = 0;
  let size = 0;
  let text = true;
  for await (const chunk of Bun.file(full).stream()) {
    hasher.update(chunk);
    size += chunk.length;
    if (keptSize < keep) {
      const part = chunk.subarray(0, keep - keptSize);
      kept.push(part);
      keptSize += part.length;
    }
    if (!text) continue;
    if (chunk.includes(0)) {
      text = false;
      continue;
    }
    try {
      decoder.decode(chunk, { stream: true });
    } catch {
      text = false;
    }
  }
  if (text) {
    try {
      decoder.decode();
    } catch {
      text = false;
    }
  }
  return { size, hash: hasher.digest("hex"), start: Buffer.concat(kept), text };
}

/**
 * The text to show of a file of `size` bytes starting with `start` (valid UTF-8): all of it, or its part before the
 * last line end within the cap (`true`: cut).
 */
function shownText(start: Uint8Array, size: number): [string, boolean] {
  const decoder = new TextDecoder();
  if (size <= TEXT_CAP) return [decoder.decode(start), false];
  const capped = start.subarray(0, TEXT_CAP);
  const lineEnd = capped.lastIndexOf(10);
  if (lineEnd >= 0) return [decoder.decode(capped.subarray(0, lineEnd + 1)), true];
  // One line longer than the cap: cut at the last whole character.
  let lead = capped.length - 1;
  while (lead > 0 && ((capped[lead] ?? 0) & 0xc0) === 0x80) lead--;
  // `lead` starts the last character: keep it only when all its bytes fit.
  const first = capped[lead] ?? 0;
  const width = first >= 0xf0 ? 4 : first >= 0xe0 ? 3 : first >= 0xc0 ? 2 : 1;
  const end = lead + width > capped.length ? lead : capped.length;
  return [decoder.decode(capped.subarray(0, end)), true];
}

/**
 * The file `path` of the workspace `folder` (DMN-089), or, for an absolute path outside it, that file, read-only
 * (DMN-310). With `knownHash` equal to the file's hash (and `knownHeadHash`, when given, to its `headHash`, `""` for
 * none) the result is `unchanged`, without content, `repo` or `HEAD` side.
 */
export async function readFile(
  folder: string,
  path: string,
  knownHash: string | undefined,
  knownHeadHash: string | undefined,
): Promise<FileContent> {
  const located = await locate(folder, path);
  await checkReadable(located.full, path);
  const mime = imageMime(located.shown);
  const scanned = await scan(located.full, mime !== undefined ? IMAGE_CAP : TEXT_CAP);
  const kind: FileKind = mime !== undefined ? "image" : scanned.text ? "text" : "binary";
  const same = knownHash === scanned.hash;
  // A text cut at the cap has no `HEAD` side, and its whole `HEAD` blob is never loaded (bounded memory).
  const compared = kind === "image" || (kind === "text" && scanned.size <= TEXT_CAP);
  // Finding the working tree runs git: a file polled as unchanged skips it unless its `HEAD` is compared.
  const holder = same && (knownHeadHash === undefined || !compared) ? undefined : await holderOf(located);
  const blob = holder !== undefined && compared ? await atHead(holder) : undefined;
  // The blob is streamed: hashed whole, kept only up to the text cap (one byte more tells a longer one), never for
  // an image.
  const head = blob === undefined ? undefined : await scanBlob(blob, kind === "text" ? TEXT_CAP + 1 : 0);
  const headHash = head?.hash;
  const unchanged = same && (knownHeadHash === undefined || (headHash ?? "") === knownHeadHash);
  const result: FileContent = { path: located.shown, kind, size: scanned.size, hash: scanned.hash };
  if (mime !== undefined) result.mime = mime;
  if (located.folder === undefined) result.outside = true;
  if (unchanged) {
    result.unchanged = true;
    return result;
  }
  if (kind === "text") {
    const [content, truncated] = shownText(scanned.start, scanned.size);
    result.content = content;
    if (truncated) result.truncated = true;
    // The `HEAD` text is shown only when it fits the cap, like the working copy's.
    if (head !== undefined && head.size <= TEXT_CAP) {
      try {
        result.head = new TextDecoder("utf-8", { fatal: true }).decode(head.start);
      } catch {
        // A `HEAD` that is no UTF-8 text has no text to compare with.
      }
    }
  } else if (kind === "image" && scanned.size <= IMAGE_CAP) {
    result.content = Buffer.from(scanned.start).toString("base64");
  }
  if (holder !== undefined) result.repo = holder.name;
  if (headHash !== undefined) result.headHash = headHash;
  return result;
}

/** A file's blob at `HEAD`, with the hex SHA-1 of its bytes and its first bytes (to tell its type). */
export interface FileAtHead {
  blob: HeadBlob;
  hash: string;
  start: Uint8Array;
  /** The path results name. */
  shown: string;
}

/**
 * The file `path` of the workspace `folder` at `HEAD` of the git working tree holding it (DMN-255, DMN-311): its
 * blob, read once to hash it (never held whole) and keeping its first `keep` bytes; the file need not exist any more.
 * `undefined` for a file `HEAD` lacks or outside every working tree.
 */
export async function readHead(folder: string, path: string, keep: number): Promise<FileAtHead | undefined> {
  const located = await locate(folder, path);
  const holder = await holderOf(located);
  const blob = holder === undefined ? undefined : await atHead(holder);
  const scanned = blob === undefined ? undefined : await scanBlob(blob, keep);
  return blob === undefined || scanned === undefined
    ? undefined
    : { blob, hash: scanned.hash, start: scanned.start, shown: located.shown };
}

/** Where a new file at `full` goes: through links (even dangling ones) to the file they name, in an existing folder. */
async function newFileTarget(full: string, path: string): Promise<string> {
  let target = full;
  for (let hop = 0; hop < MAX_LINKS; hop++) {
    const info = await lstat(target).catch(() => undefined);
    if (info?.isSymbolicLink() !== true) break;
    const link = await readlink(target);
    target = isAbsolute(link) ? link : join(dirname(target), link);
  }
  const parent = await canonical(dirname(target));
  if (parent === undefined || !(await stat(parent)).isDirectory()) throw fail.noFolder(path);
  return join(parent, basename(target));
}

/**
 * Writes `content` to the file `path` of the workspace `folder` (DMN-090) only when it still has `expectedHash` or,
 * without one, when it does not exist; otherwise `conflict` and nothing is written. The write is atomic,
 * keeps the file's permissions, goes through links and creates no folder. A path outside the folder is refused,
 * absolute or not, before the disk is touched (DMN-313).
 */
export async function writeFile(
  folder: string,
  path: string,
  content: string,
  expectedHash: string | undefined,
): Promise<FileWritten> {
  const resolved = resolve(folder, path);
  if ("outside" in resolved) throw fail.readOnly(path);
  const full = join(folder, resolved.inside);
  // Writes are serialized by the file they reach, whichever path (a link, a linked folder) names it: an existing
  // file's real path, else where a new one would be created. Both are found again inside the critical section.
  const target = (await canonical(full)) ?? (await newFileTarget(full, path).catch(() => full));
  return serialized(target, async () => {
    const existing = await canonical(full);
    const bytes = Buffer.from(content, "utf8");
    if (existing !== undefined) {
      await checkReadable(existing, path);
      const current = await scan(existing, 0);
      if (expectedHash === undefined) throw fail.changed(`${path} already exists`);
      if (expectedHash !== current.hash) throw fail.changed(`${path} changed on disk since it was read`);
      await replaceFile(existing, bytes, (await stat(existing)).mode & 0o7777);
    } else {
      if (expectedHash !== undefined) throw fail.changed(`${path} no longer exists`);
      await createFile(await newFileTarget(full, path), bytes, path);
    }
    return { path: resolved.inside, hash: sha1(bytes), size: bytes.length };
  });
}

/** The write running or queued last for each target file: the next one of the same file starts after it. */
const writing = new Map<string, Promise<unknown>>();

/**
 * Runs `work` after every earlier write of `key` settled, so the check of a write (the file's hash, or its absence)
 * and its replacement are never interleaved with another write of the same file in this daemon.
 */
function serialized<T>(key: string, work: () => Promise<T>): Promise<T> {
  const result = (writing.get(key) ?? Promise.resolve()).then(work);
  const settled = result.then(
    () => undefined,
    () => undefined,
  );
  writing.set(key, settled);
  void settled.then(() => {
    if (writing.get(key) === settled) writing.delete(key);
  });
  return result;
}

/** A temporary file next to `target`, unique even for writes started in the same millisecond. */
function temporaryFor(target: string): string {
  return join(dirname(target), `.${basename(target)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
}

/**
 * Creates `target` holding `bytes`, whole or not at all: the bytes go to a temporary file hard-linked to `target`,
 * which fails when `target` exists (made by anyone since the check, another process included) instead of replacing
 * it: `conflict`.
 */
async function createFile(target: string, bytes: Uint8Array, path: string): Promise<void> {
  const temporary = temporaryFor(target);
  try {
    await writeBytes(temporary, bytes, { flag: "wx" });
    await link(temporary, target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw fail.changed(`${path} already exists`);
    throw error;
  } finally {
    await rm(temporary, { force: true });
  }
}

/** Writes `bytes` to a temporary file next to `target` and renames it over it, with `mode`. */
async function replaceFile(target: string, bytes: Uint8Array, mode: number): Promise<void> {
  const temporary = temporaryFor(target);
  try {
    await writeBytes(temporary, bytes, { flag: "wx" });
    await chmod(temporary, mode);
    await rename(temporary, target);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}
