/**
 * A push device of the tests: its ECDH key pair and authentication secret, and what it does with a push body (RFC 8291
 * §3.4, RFC 8188) to read the message.
 */

export const ECDH = { name: "ECDH", namedCurve: "P-256" } as const;

/** A device's keys: its ECDH pair, its public point (`p256dh`) and its 16-byte `auth` secret. */
export interface Device {
  keys: CryptoKeyPair;
  p256dh: Uint8Array<ArrayBuffer>;
  auth: Uint8Array<ArrayBuffer>;
}

export async function device(): Promise<Device> {
  const keys = await crypto.subtle.generateKey(ECDH, true, ["deriveBits"]);
  const p256dh = new Uint8Array(await crypto.subtle.exportKey("raw", keys.publicKey));
  return { keys, p256dh, auth: crypto.getRandomValues(new Uint8Array(16)) };
}

async function hkdf(
  salt: Uint8Array<ArrayBuffer>,
  ikm: Uint8Array<ArrayBuffer>,
  info: string | Uint8Array<ArrayBuffer>,
  length: number,
) {
  const key = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  const bytes = typeof info === "string" ? new TextEncoder().encode(info) : info;
  return new Uint8Array(
    await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info: bytes }, key, length * 8),
  );
}

/** The message of a push body (one 4096-byte record, last-record delimiter); `undefined` when its keys do not open it. */
export async function decrypt(
  device: CryptoKeyPair,
  auth: Uint8Array<ArrayBuffer>,
  body: Uint8Array<ArrayBuffer>,
): Promise<string | undefined> {
  const salt = body.subarray(0, 16);
  if (new DataView(body.buffer, body.byteOffset).getUint32(16) !== 4096) throw new Error("not one 4096-byte record");
  const keyLength = body[20] ?? 0;
  const asPublic = body.subarray(21, 21 + keyLength);
  const uaPublic = new Uint8Array(await crypto.subtle.exportKey("raw", device.publicKey));
  const server = await crypto.subtle.importKey("raw", asPublic, ECDH, false, []);
  const ecdh = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: server }, device.privateKey, 256));
  const info = new Uint8Array([...new TextEncoder().encode("WebPush: info\0"), ...uaPublic, ...asPublic]);
  const ikm = await hkdf(auth, ecdh, info, 32);
  const cek = await hkdf(salt, ikm, "Content-Encoding: aes128gcm\0", 16);
  const nonce = await hkdf(salt, ikm, "Content-Encoding: nonce\0", 12);
  const key = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["decrypt"]);
  let plain: Uint8Array<ArrayBuffer>;
  try {
    plain = new Uint8Array(
      await crypto.subtle.decrypt({ name: "AES-GCM", iv: nonce }, key, body.subarray(21 + keyLength)),
    );
  } catch {
    return undefined;
  }
  if (plain.at(-1) !== 2) throw new Error("no last-record delimiter");
  return new TextDecoder().decode(plain.subarray(0, -1));
}
