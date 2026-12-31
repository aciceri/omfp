/**
 * Identifiers of the kernel: ULIDs for threads (26 Crockford base32 characters, 48 bits of milliseconds then 80 random
 * bits, so they sort by creation time; within one millisecond the random part counts up, keeping them sorted), stable
 * workspace ids derived from the folder's path, and random secrets (token, epochs, URL keys).
 */

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
/** Thread and swarm reservations are a single Crockford base32 path component. */
export const validThreadId = (id: string) => /^[0-9A-HJKMNP-TV-Z]{26}$/.test(id);
const TIME_CHARS = 10;
const RANDOM_CHARS = 16;

let lastTime = -1;
/** The random part of the last ULID, one base32 digit per entry. */
let lastRandom: number[] = [];

/** A new ULID, greater than every earlier one of this process. */
export function ulid(now: number = Date.now()): string {
  if (now <= lastTime) {
    increment(lastRandom);
  } else {
    lastTime = now;
    lastRandom = Array.from(crypto.getRandomValues(new Uint8Array(RANDOM_CHARS)), (byte) => byte & 31);
  }
  let time = "";
  let rest = lastTime;
  for (let index = 0; index < TIME_CHARS; index++) {
    time = CROCKFORD.charAt(rest % 32) + time;
    rest = Math.floor(rest / 32);
  }
  return time + lastRandom.map((digit) => CROCKFORD.charAt(digit)).join("");
}

/** Adds one to a base32 number; an overflow (2^80 ids in one millisecond) wraps, which cannot happen in practice. */
function increment(digits: number[]): void {
  for (let index = digits.length - 1; index >= 0; index--) {
    const digit = (digits[index] ?? 0) + 1;
    digits[index] = digit & 31;
    if (digit < 32) return;
  }
}

/** The id of the workspace at `path` (absolute, resolved): the same path always gets the same id. */
export function workspaceId(path: string): string {
  return new Bun.CryptoHasher("sha256").update(path).digest("hex").slice(0, 26);
}

/** `bytes` random bytes as URL-safe base64, without padding. */
export function secret(bytes = 24): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(bytes))).toString("base64url");
}
