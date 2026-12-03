/**
 * Web Push crypto on WebCrypto (DMN-920..DMN-922, DMN-924): the VAPID key (RFC 8292), an ECDSA P-256 key kept as
 * PKCS#8, its `Authorization` header (an ES256 JWT for the endpoint's origin, 12 hours), the `aes128gcm` body of RFC
 * 8291 (one RFC 8188 record from an ephemeral ECDH P-256 key, the device's `p256dh` key and `auth` secret through
 * HKDF-SHA-256), the `Topic` of a tag (RFC 8030) and the checks of a subscription's endpoint and keys.
 */

const subtle = crypto.subtle;

/** What the VAPID JWT names as the sender (RFC 8292 `sub`). */
const CONTACT = "https://github.com/aciceri/omfp";
/** How long the VAPID JWT is valid, in seconds. */
const JWT_LIFETIME_S = 12 * 60 * 60;
/** The size of the one `aes128gcm` record (RFC 8188): a push service takes 4096 bytes of body. */
const RECORD_SIZE = 4096;
/** The `aes128gcm` header: salt, record size, key id length and the 65-byte uncompressed public key. */
const HEADER_LEN = 16 + 4 + 1 + 65;
/** The longest message: the body is at most 4096 bytes, header, padding delimiter and tag included. */
export const MAX_PLAINTEXT = RECORD_SIZE - HEADER_LEN - 1 - 16;
/** The length of a `Topic` (RFC 8030 §5.4), in base64url characters. */
const TOPIC_LEN = 32;

const P256 = { name: "ECDSA", namedCurve: "P-256" } as const;
const ECDH = { name: "ECDH", namedCurve: "P-256" } as const;
const encoder = new TextEncoder();

/** Unpadded base64url of `bytes`. */
export function base64url(bytes: Uint8Array<ArrayBuffer>): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64url");
}

/** The bytes of strict unpadded (or padded) base64url; `undefined` when `text` is not base64url. */
export function fromBase64url(text: string): Uint8Array<ArrayBuffer> | undefined {
  if (!/^[A-Za-z0-9_-]*={0,2}$/.test(text) || text.replace(/=+$/, "").length % 4 === 1) return undefined;
  return new Uint8Array(Buffer.from(text, "base64url"));
}

/** A new VAPID key, as PKCS#8 bytes to keep. */
export async function generateVapidKey(): Promise<Uint8Array<ArrayBuffer>> {
  const pair = await subtle.generateKey(P256, true, ["sign", "verify"]);
  return new Uint8Array(await subtle.exportKey("pkcs8", pair.privateKey));
}

/** The uncompressed P-256 point of a JWK's `x` and `y`. */
function point(jwk: JsonWebKey): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(65);
  out[0] = 4;
  out.set(fromBase64url(jwk.x ?? "") ?? new Uint8Array(32), 1);
  out.set(fromBase64url(jwk.y ?? "") ?? new Uint8Array(32), 33);
  return out;
}

/** The daemon's VAPID key (RFC 8292). */
export class VapidKey {
  private constructor(
    private readonly key: CryptoKey,
    /** The uncompressed public point in unpadded base64url (`applicationServerKey`). */
    readonly publicKey: string,
  ) {}

  /** The key kept as `pkcs8`. */
  static async fromPkcs8(pkcs8: Uint8Array<ArrayBuffer>): Promise<VapidKey> {
    const key = await subtle.importKey("pkcs8", pkcs8, P256, true, ["sign"]);
    const jwk = await subtle.exportKey("jwk", key);
    return new VapidKey(key, base64url(point(jwk)));
  }

  /** The `Authorization` header of a push to `endpoint`: an ES256 JWT for its origin, valid 12 hours from `nowMs`. */
  async authorization(endpoint: URL, nowMs: number): Promise<string> {
    const header = base64url(encoder.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
    const exp = Math.floor(nowMs / 1000) + JWT_LIFETIME_S;
    const claims = base64url(encoder.encode(JSON.stringify({ aud: endpoint.origin, exp, sub: CONTACT })));
    const signed = `${header}.${claims}`;
    // WebCrypto's ECDSA signature is `r || s`, the JWS form.
    const signature = await subtle.sign({ name: "ECDSA", hash: "SHA-256" }, this.key, encoder.encode(signed));
    return `vapid t=${signed}.${base64url(new Uint8Array(signature))}, k=${this.publicKey}`;
  }
}

/** `length` bytes of HKDF-SHA-256 of `ikm` with `salt` and `info`. */
async function hkdf(
  salt: Uint8Array<ArrayBuffer>,
  ikm: Uint8Array<ArrayBuffer>,
  info: Uint8Array<ArrayBuffer>,
  length: number,
): Promise<Uint8Array<ArrayBuffer>> {
  const key = await subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, key, length * 8));
}

function concat(...parts: Uint8Array<ArrayBuffer>[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** What `encrypt` takes instead of fresh randomness: the known-answer test of RFC 8291 Appendix A. */
export interface FixedRandomness {
  salt: Uint8Array<ArrayBuffer>;
  /** The application server's ECDH key pair. */
  serverKey: CryptoKeyPair;
}

/**
 * `plaintext` encrypted for the device of `p256dh` (its uncompressed P-256 key) and `auth` (its 16-byte secret): the
 * `aes128gcm` body of RFC 8291, one record with a new salt and a new ephemeral key. Throws for a message a push
 * cannot carry and for a key that is no P-256 point.
 */
export async function encrypt(
  p256dh: Uint8Array<ArrayBuffer>,
  auth: Uint8Array<ArrayBuffer>,
  plaintext: Uint8Array<ArrayBuffer>,
  fixed?: FixedRandomness,
): Promise<Uint8Array<ArrayBuffer>> {
  if (plaintext.length > MAX_PLAINTEXT) {
    throw new Error(`the message is ${plaintext.length} bytes, more than a push takes (${MAX_PLAINTEXT})`);
  }
  const salt = fixed?.salt ?? crypto.getRandomValues(new Uint8Array(16));
  const serverKey = fixed?.serverKey ?? (await subtle.generateKey(ECDH, true, ["deriveBits"]));
  const asPublic = new Uint8Array(await subtle.exportKey("raw", serverKey.publicKey));
  let device: CryptoKey;
  try {
    device = await subtle.importKey("raw", p256dh, ECDH, false, []);
  } catch {
    throw new Error("the device's p256dh key is no P-256 point");
  }
  const ecdh = new Uint8Array(await subtle.deriveBits({ name: "ECDH", public: device }, serverKey.privateKey, 256));
  const ikm = await hkdf(auth, ecdh, concat(encoder.encode("WebPush: info\0"), p256dh, asPublic), 32);
  const cek = await hkdf(salt, ikm, encoder.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, encoder.encode("Content-Encoding: nonce\0"), 12);
  const key = await subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  // The padding delimiter of the last record (RFC 8188 §2).
  const record = concat(plaintext, Uint8Array.of(2));
  const sealed = new Uint8Array(await subtle.encrypt({ name: "AES-GCM", iv: nonce, tagLength: 128 }, key, record));
  const header = new Uint8Array(21);
  header.set(salt);
  new DataView(header.buffer).setUint32(16, RECORD_SIZE);
  header[20] = asPublic.length;
  return concat(header, asPublic, sealed);
}

/** The `Topic` of a message tagged `tag` (RFC 8030 §5.4): 32 base64url characters of the tag's SHA-256. */
export async function topic(tag: string): Promise<string> {
  const hash = new Uint8Array(await subtle.digest("SHA-256", encoder.encode(tag)));
  return base64url(hash.subarray(0, (TOPIC_LEN / 4) * 3));
}

const LOOPBACK = /^(localhost|127(\.\d{1,3}){3}|::1)$/;

/** `endpoint` as a URL the daemon pushes to: `https:`, or `http:` to a loopback host; else why not. */
export function checkEndpoint(endpoint: string): URL | string {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return `the push endpoint \`${endpoint}\` is not a URL`;
  }
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if ((url.protocol === "https:" && host !== "") || (url.protocol === "http:" && LOOPBACK.test(host))) return url;
  return `the push endpoint \`${endpoint}\` must be an https: URL (http: only to a loopback host)`;
}

/** A subscription's keys decoded: `p256dh` an uncompressed P-256 point (65 bytes), `auth` 16 bytes; else why not. */
export function decodeKeys(
  p256dh: string,
  auth: string,
): { p256dh: Uint8Array<ArrayBuffer>; auth: Uint8Array<ArrayBuffer> } | string {
  const point = fromBase64url(p256dh);
  if (point === undefined || point.length !== 65 || point[0] !== 4) {
    return "`keys.p256dh` must be an uncompressed P-256 key (65 bytes) in base64url";
  }
  const secret = fromBase64url(auth);
  if (secret === undefined || secret.length !== 16) return "`keys.auth` must be a 16-byte secret in base64url";
  return { p256dh: point, auth: secret };
}
