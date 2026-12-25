/** DMN-1733, DMN-1747, DMN-1751. Operator settings are bounded regular files owned by the daemon user or root. */
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { decode, isObject } from "@omfp/core";

export const field = decode.where(decode.str, (s) => s.length > 0 && s.length <= 4096 && !s.includes("\0"));
export const path = decode.where(field, isAbsolute);
export const destination = decode.where(field, (s) => {
  if (/[\r\n]/.test(s)) return false;
  if (isAbsolute(s)) return true;
  if (!/^(?:ssh|https):\/\//.test(s)) return false;
  const u = new URL(s);
  return !u.password && !u.search && !u.hash && (u.protocol === "ssh:" || !u.username) && u.hostname.length > 0;
});
export function reasonOf(error: unknown) {
  return isObject(error) && typeof error.code === "string" && /^E[A-Z]{1,16}$/.test(error.code)
    ? error.code
    : "invalid";
}
const limit = 256 * 1024;
export function settings<T>(
  configDir: string,
  file: "harnesses.json" | "integrations.json" | "peers.json" | "handoffs.json",
  parse: decode.Decoder<T>,
) {
  let fd: number;
  try {
    fd = openSync(join(configDir, file), constants.O_RDONLY | constants.O_NONBLOCK);
  } catch (error) {
    if (isObject(error) && error.code === "ENOENT") return undefined;
    throw error;
  }
  try {
    const info = fstatSync(fd);
    if (
      !info.isFile() ||
      info.size > limit ||
      (info.mode & (file === "peers.json" || file === "handoffs.json" ? 0o077 : 0o022)) !== 0 ||
      (info.uid !== 0 && info.uid !== process.getuid?.())
    )
      decode.fail();
    const bytes = Buffer.alloc(info.size + 1);
    if (readSync(fd, bytes) !== info.size) decode.fail();
    return parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, info.size))));
  } finally {
    closeSync(fd);
  }
}
