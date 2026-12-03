// Web Push crypto: the `aes128gcm` body against RFC 8291's own example, what a device does to read it, the VAPID JWT,
// the topic of a tag and the checks of a subscription.

import { expect, test } from "bun:test";
import {
  base64url,
  checkEndpoint,
  decodeKeys,
  encrypt,
  fromBase64url,
  generateVapidKey,
  MAX_PLAINTEXT,
  topic,
  VapidKey,
} from "../../src/features/push/webpush.ts";
import { decrypt, device, ECDH } from "./device.ts";

const b64 = (text: string) => fromBase64url(text) as Uint8Array<ArrayBuffer>;

/** An ECDH key pair from RFC 8291's private scalar and public point. */
async function keyPair(privateKey: string, publicKey: string): Promise<CryptoKeyPair> {
  const point = b64(publicKey);
  const jwk = { kty: "EC", crv: "P-256", x: base64url(point.subarray(1, 33)), y: base64url(point.subarray(33)) };
  return {
    privateKey: await crypto.subtle.importKey("jwk", { ...jwk, d: privateKey }, ECDH, true, ["deriveBits"]),
    publicKey: await crypto.subtle.importKey("jwk", jwk, ECDH, true, []),
  };
}

// spec: DMN-921
test("the body is RFC 8291's example for its keys, salt and message", async () => {
  // RFC 8291, Appendix A.
  const serverKey = await keyPair(
    "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw",
    "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8",
  );
  const body = await encrypt(
    b64("BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4"),
    b64("BTBZMqHH6r4Tts7J_aSIgg"),
    new TextEncoder().encode("When I grow up, I want to be a watermelon"),
    { salt: b64("DGv6ra1nlYgDCS1FRnbzlw"), serverKey },
  );

  expect(base64url(body)).toBe(
    "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
  );
});

// spec: DMN-921
test("only the device reads the message, and every body has a new salt and server key", async () => {
  const reader = await device();
  const message = new TextEncoder().encode('{"title":"Deploy","body":"needs you"}');

  const body = await encrypt(reader.p256dh, reader.auth, message);
  const again = await encrypt(reader.p256dh, reader.auth, message);

  expect(await decrypt(reader.keys, reader.auth, body)).toBe('{"title":"Deploy","body":"needs you"}');
  expect(body.length).toBe(86 + message.length + 1 + 16);
  expect(body.subarray(0, 16)).not.toEqual(again.subarray(0, 16));
  expect(body.subarray(21, 86)).not.toEqual(again.subarray(21, 86));
  const other = await device();
  expect(await decrypt(other.keys, other.auth, body)).toBeUndefined();

  expect(await encrypt(reader.p256dh, reader.auth, new Uint8Array(MAX_PLAINTEXT))).toHaveLength(4096);
  await expect(encrypt(reader.p256dh, reader.auth, new Uint8Array(MAX_PLAINTEXT + 1))).rejects.toThrow(
    "more than a push",
  );
  await expect(encrypt(new Uint8Array(65).fill(4), reader.auth, new Uint8Array(2))).rejects.toThrow("no P-256 point");
});

// spec: DMN-920, DMN-922
test("the VAPID JWT is signed by the key for the endpoint's origin, valid 12 hours", async () => {
  const key = await VapidKey.fromPkcs8(await generateVapidKey());
  const header = await key.authorization(new URL("https://push.example.net:8443/wpush/v2/abc?x=1"), 1_799_999_999_000);

  const [, token, publicKey] = /^vapid t=(.+), k=(.+)$/.exec(header) ?? [];
  expect(publicKey).toBe(key.publicKey);
  const point = b64(publicKey ?? "");
  expect([point.length, point[0]]).toEqual([65, 4]);
  const [head, claims, signature] = (token ?? "").split(".");
  const verifier = await crypto.subtle.importKey("raw", point, { name: "ECDSA", namedCurve: "P-256" }, false, [
    "verify",
  ]);
  const verified = await crypto.subtle.verify(
    { name: "ECDSA", hash: "SHA-256" },
    verifier,
    b64(signature ?? ""),
    new TextEncoder().encode(`${head}.${claims}`),
  );
  expect(verified).toBe(true);
  expect(JSON.parse(Buffer.from(head ?? "", "base64url").toString())).toEqual({ typ: "JWT", alg: "ES256" });
  expect(JSON.parse(Buffer.from(claims ?? "", "base64url").toString())).toEqual({
    aud: "https://push.example.net:8443",
    exp: 1_799_999_999 + 12 * 60 * 60,
    sub: "https://github.com/aciceri/omfp",
  });
});

// spec: DMN-922
test("the topic is 32 base64url characters, the same for the same tag", async () => {
  const tagged = await topic("01JTHREAD");
  expect(tagged).toMatch(/^[A-Za-z0-9_-]{32}$/);
  expect(await topic("01JTHREAD")).toBe(tagged);
  expect(await topic("01JOTHER")).not.toBe(tagged);
});

// spec: DMN-924
test("endpoints are https or loopback http, keys must decode", async () => {
  for (const endpoint of [
    "https://fcm.googleapis.com/fcm/send/abc",
    "http://127.0.0.1:4100/push/1",
    "http://[::1]:4100/push/1",
    "http://localhost:4100/push/1",
  ]) {
    expect(checkEndpoint(endpoint)).toBeInstanceOf(URL);
  }
  for (const endpoint of ["http://push.example.net/1", "ftp://127.0.0.1/1", "not a url", "https://"]) {
    expect(typeof checkEndpoint(endpoint)).toBe("string");
  }
  const { p256dh, auth } = await device();
  expect(typeof decodeKeys(base64url(p256dh), base64url(auth))).toBe("object");
  expect(typeof decodeKeys(base64url(p256dh.subarray(1)), base64url(auth))).toBe("string");
  expect(typeof decodeKeys(base64url(p256dh), base64url(auth.subarray(1)))).toBe("string");
  expect(typeof decodeKeys("!!", base64url(auth))).toBe("string");
});
