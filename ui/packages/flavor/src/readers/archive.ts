/**
 * The archive reader: zip and tar files (plain, `.tar.gz`/`.tgz`, `.tar.zst`/`.tzst`). The file lists its members
 * (size, date, path); `<archive>:<member>` reads one member as text (binary members are described, not shown);
 * `<archive>:<folder>/` lists the members under a folder. The extensions, the largest member read, and the time a read
 * may take are options.
 */

import type { FileReadCall, ReaderAnswer } from "../../../daemon/src/workspace/api.ts";
import { deadline, formatSize, textOf } from "./common.ts";
import { type ArchiveMember, memberPath, type TarCompression, tarMember, tarMembers } from "./tar.ts";
import { zipMember, zipMembers } from "./zip.ts";

/** What the archive reader takes. */
export interface ArchiveOptions {
  /** The zip extensions; `[".zip", ".jar", ".whl"]` by default. */
  zip?: string[];
  /** The tar extensions; `[".tar", ".tar.gz", ".tgz", ".tar.zst", ".tzst"]` by default. */
  tar?: string[];
  /** The largest member read, in bytes, uncompressed; 8 MiB by default. */
  maxMemberBytes?: number;
  /** How long one read may take, in ms; 30 s by default. */
  timeoutMs?: number;
}

const DEFAULTS: Required<ArchiveOptions> = {
  zip: [".zip", ".jar", ".whl"],
  tar: [".tar", ".tar.gz", ".tgz", ".tar.zst", ".tzst"],
  maxMemberBytes: 8 * 1024 * 1024,
  timeoutMs: 30_000,
};

/** What `read` tells the model about archives. */
export const ARCHIVE_DESCRIPTION =
  "an archive: the file lists its members (size, date, path); `<archive>:<member path>` reads a member as text, " +
  "`<archive>:<folder>/` lists a folder's members.";

/** The archive reader's extensions and its `read`. */
export function archiveReader(options: ArchiveOptions = {}) {
  const settings = { ...DEFAULTS, ...options };
  const zipExtensions = settings.zip.map((extension) => extension.toLowerCase());
  const tarExtensions = settings.tar.map((extension) => extension.toLowerCase());
  return {
    extensions: [...zipExtensions, ...tarExtensions],
    async read(path: string, call: FileReadCall): Promise<ReaderAnswer> {
      using read = deadline(call.signal, settings.timeoutMs, path);
      const signal = read.signal;
      const lower = path.toLowerCase();
      const isZip = zipExtensions.some((extension) => lower.endsWith(extension));
      const compression: TarCompression = /\.(tar\.gz|tgz|gz)$/.test(lower)
        ? "gzip"
        : /\.(tar\.zst|tzst|zst)$/.test(lower)
          ? "zstd"
          : "none";
      const members = () => (isZip ? zipMembers(path, signal) : tarMembers(path, compression, signal));
      const selector = call.selector;
      if (selector === undefined) return { text: listing(path, await members()), contentType: "text/plain" };
      const name = memberPath(selector);
      if (!name.endsWith("/")) {
        const bytes = isZip
          ? await zipMember(path, name, settings.maxMemberBytes, signal)
          : await tarMember(path, compression, name, settings.maxMemberBytes, signal);
        if (bytes !== undefined) {
          const text = textOf(bytes);
          return {
            text: text ?? `${name} is binary (${formatSize(bytes.length)}); it is not shown`,
            contentType: "text/plain",
          };
        }
      }
      const folder = name.endsWith("/") ? name : `${name}/`;
      const inside = (await members()).filter((member) => {
        const at = memberPath(member.name);
        return at.startsWith(folder) && at !== folder;
      });
      if (inside.length === 0) throw new Error(`${path} has no member ${name}; read ${path} to list them`);
      return { text: listing(`${path}:${folder}`, inside), contentType: "text/plain" };
    },
  };
}

/** Two digits. */
const pad = (value: number) => String(value).padStart(2, "0");

/** The listing of `members` under a line naming `what`. */
function listing(what: string, members: ArchiveMember[]): string {
  const files = members.filter((member) => !member.directory);
  const total = files.reduce((sum, member) => sum + member.size, 0);
  const lines = members.map((member) => {
    const { mtime } = member;
    const date = Number.isNaN(mtime.getTime())
      ? "                "
      : `${mtime.getFullYear()}-${pad(mtime.getMonth() + 1)}-${pad(mtime.getDate())} ${pad(mtime.getHours())}:${pad(mtime.getMinutes())}`;
    const link = member.link === undefined ? "" : ` ${member.link.hard ? "=>" : "->"} ${member.link.target}`;
    return `${(member.directory ? "-" : formatSize(member.size)).padStart(9)}  ${date}  ${member.name}${link}`;
  });
  const count = `${files.length} ${files.length === 1 ? "file" : "files"}`;
  return [`${what}: ${count}, ${formatSize(total)} uncompressed`, ...lines].join("\n");
}
