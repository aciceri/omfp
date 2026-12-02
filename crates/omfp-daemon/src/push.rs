//! Web Push (DMN-920..DMN-924): the daemon pushes notifications to the devices that subscribed (`push.subscribe`,
//! PRT-242), phones with the installed PWA among them, through their push service.
//!
//! The VAPID key (RFC 8292) is an ECDSA P-256 key generated once and kept in the store; `push.key` gives its public
//! half to `PushManager.subscribe`. Each message is UTF-8 JSON (`{ title, body, tag?, url?, threadId? }`) encrypted as
//! one `aes128gcm` record (RFC 8188) with the keys of RFC 8291: an ephemeral ECDH P-256 key, the device's `p256dh`
//! key and `auth` secret through HKDF-SHA-256. The request carries `Authorization: vapid t=<JWT>, k=<key>` (an ES256
//! JWT whose `aud` is the endpoint's origin, `exp` 12 hours on), `TTL: 86400`, `Urgency` and a `Topic` from the tag,
//! so a newer message of the same tag replaces one the service still holds. A device whose push service answers 404 or
//! 410 is gone: its subscription is dropped; other failures are only logged. All crypto is `ring`'s.

use std::net::IpAddr;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD_INDIFFERENT as B64;
use omfp_protocol::Urgency;
use ring::rand::{SecureRandom, SystemRandom};
use ring::signature::{ECDSA_P256_SHA256_FIXED_SIGNING, EcdsaKeyPair, KeyPair as _};
use ring::{aead, agreement, digest, hkdf};
use serde::Serialize;
use tracing::{info, warn};

use crate::store::{PushSubscription, Store, StoreError};

/// What the VAPID JWT names as the sender (RFC 8292 `sub`).
const CONTACT: &str = "https://github.com/aciceri/omfp";
/// How long a push service keeps a message for an unreachable device, in seconds.
const TTL: &str = "86400";
/// How long the VAPID JWT is valid.
const JWT_LIFETIME: Duration = Duration::from_hours(12);
/// How long the daemon waits for a push service.
const TIMEOUT: Duration = Duration::from_secs(10);
/// The record size of the one `aes128gcm` record (RFC 8188); a push service takes 4096 bytes of body.
const RECORD_SIZE: u32 = 4096;
/// The `aes128gcm` header: salt, record size, key id length and the 65-byte uncompressed public key.
const HEADER_LEN: usize = 16 + 4 + 1 + 65;
/// The longest message: the body is at most 4096 bytes, header, padding delimiter and tag included.
const MAX_PLAINTEXT: usize = RECORD_SIZE as usize - HEADER_LEN - 1 - 16;
/// The longest `Topic` (RFC 8030), in base64url characters.
const TOPIC_LEN: usize = 32;

/// Why a push could not be prepared.
#[derive(Debug, thiserror::Error)]
pub enum PushError {
    #[error("{0}")]
    Invalid(String),
    #[error(transparent)]
    Store(#[from] StoreError),
}

impl From<ring::error::Unspecified> for PushError {
    fn from(_: ring::error::Unspecified) -> Self {
        Self::Invalid("a cryptographic operation failed".to_owned())
    }
}

/// What a device shows (the push message, DMN-921): text only; pressing it goes to `url`, a path of the UI.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Message {
    pub title: String,
    pub body: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tag: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<String>,
}

impl Message {
    /// A message about thread `thread_id`: tagged with it, pressing it opens the thread.
    #[must_use]
    pub fn about_thread(thread_id: &str, title: &str, body: &str) -> Self {
        Self {
            title: title.to_owned(),
            body: body.to_owned(),
            tag: Some(thread_id.to_owned()),
            url: Some(thread_url(thread_id)),
            thread_id: Some(thread_id.to_owned()),
        }
    }
}

/// The UI path that opens thread `thread_id`.
#[must_use]
pub fn thread_url(thread_id: &str) -> String {
    format!("/#thread={thread_id}")
}

/// The daemon's VAPID key (RFC 8292).
pub struct VapidKey {
    pair: EcdsaKeyPair,
    /// The uncompressed public point in unpadded base64url.
    public: String,
}

impl std::fmt::Debug for VapidKey {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("VapidKey")
            .field("public", &self.public)
            .finish_non_exhaustive()
    }
}

impl VapidKey {
    /// A new key, as PKCS#8 bytes to keep.
    pub fn generate() -> Result<Vec<u8>, PushError> {
        Ok(
            EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &SystemRandom::new())?
                .as_ref()
                .to_vec(),
        )
    }

    /// The key kept as `pkcs8`.
    pub fn from_pkcs8(pkcs8: &[u8]) -> Result<Self, PushError> {
        let pair = EcdsaKeyPair::from_pkcs8(
            &ECDSA_P256_SHA256_FIXED_SIGNING,
            pkcs8,
            &SystemRandom::new(),
        )
        .map_err(|error| PushError::Invalid(format!("the VAPID key is unusable: {error}")))?;
        let public = B64.encode(pair.public_key().as_ref());
        Ok(Self { pair, public })
    }

    /// The public key, the uncompressed P-256 point in unpadded base64url (`applicationServerKey`).
    #[must_use]
    pub fn public_key(&self) -> &str {
        &self.public
    }

    /// The `Authorization` header for a push to `endpoint` (RFC 8292): an ES256 JWT for the endpoint's origin,
    /// valid 12 hours from `now`.
    pub fn authorization(
        &self,
        endpoint: &reqwest::Url,
        now: SystemTime,
    ) -> Result<String, PushError> {
        let exp = (now + JWT_LIFETIME)
            .duration_since(UNIX_EPOCH)
            .map_or(0, |since| since.as_secs());
        let header = B64.encode(br#"{"typ":"JWT","alg":"ES256"}"#);
        let claims = serde_json::json!({
            "aud": endpoint.origin().ascii_serialization(),
            "exp": exp,
            "sub": CONTACT,
        });
        let claims = B64.encode(claims.to_string());
        let signed = format!("{header}.{claims}");
        let signature = self.pair.sign(&SystemRandom::new(), signed.as_bytes())?;
        Ok(format!(
            "vapid t={signed}.{}, k={}",
            B64.encode(signature.as_ref()),
            self.public
        ))
    }
}

/// An HKDF output length.
struct Len(usize);

impl hkdf::KeyType for Len {
    fn len(&self) -> usize {
        self.0
    }
}

/// `L` bytes of HKDF-Expand of `prk` with `info`.
fn expand<const L: usize>(prk: &hkdf::Prk, info: &[&[u8]]) -> Result<[u8; L], PushError> {
    let mut out = [0; L];
    prk.expand(info, Len(L))?.fill(&mut out)?;
    Ok(out)
}

/// The content encryption key and nonce of RFC 8291 §3.4 for a message from `as_public` to `ua_public` with ECDH
/// secret `ecdh`, authentication secret `auth` and `salt`.
fn content_keys(
    ecdh: &[u8],
    auth: &[u8],
    ua_public: &[u8],
    as_public: &[u8],
    salt: &[u8],
) -> Result<([u8; 16], [u8; 12]), PushError> {
    let prk_key = hkdf::Salt::new(hkdf::HKDF_SHA256, auth).extract(ecdh);
    let ikm: [u8; 32] = expand(&prk_key, &[b"WebPush: info\0", ua_public, as_public])?;
    let prk = hkdf::Salt::new(hkdf::HKDF_SHA256, salt).extract(&ikm);
    Ok((
        expand(&prk, &[b"Content-Encoding: aes128gcm\0"])?,
        expand(&prk, &[b"Content-Encoding: nonce\0"])?,
    ))
}

/// `plaintext` encrypted for the device of `p256dh` (its uncompressed P-256 key) and `auth` (its 16-byte secret):
/// the `aes128gcm` body of RFC 8291, one record with a new salt and a new ephemeral key.
pub fn encrypt(p256dh: &[u8], auth: &[u8], plaintext: &[u8]) -> Result<Vec<u8>, PushError> {
    if plaintext.len() > MAX_PLAINTEXT {
        return Err(PushError::Invalid(format!(
            "the message is {} bytes, more than a push takes ({MAX_PLAINTEXT})",
            plaintext.len()
        )));
    }
    let rng = SystemRandom::new();
    let mut salt = [0; 16];
    rng.fill(&mut salt)?;
    let private = agreement::EphemeralPrivateKey::generate(&agreement::ECDH_P256, &rng)?;
    let as_public = private.compute_public_key()?;
    let as_public = as_public.as_ref();
    let peer = agreement::UnparsedPublicKey::new(&agreement::ECDH_P256, p256dh);
    let (cek, nonce) = agreement::agree_ephemeral(private, &peer, |ecdh| {
        content_keys(ecdh, auth, p256dh, as_public, &salt)
    })
    .map_err(|_| PushError::Invalid("the device's p256dh key is no P-256 point".to_owned()))??;
    let key = aead::LessSafeKey::new(aead::UnboundKey::new(&aead::AES_128_GCM, &cek)?);
    let mut record = Vec::with_capacity(plaintext.len() + 1 + key.algorithm().tag_len());
    record.extend_from_slice(plaintext);
    // The padding delimiter of the last record (RFC 8188 §2).
    record.push(2);
    key.seal_in_place_append_tag(
        aead::Nonce::assume_unique_for_key(nonce),
        aead::Aad::empty(),
        &mut record,
    )?;
    let mut body = Vec::with_capacity(HEADER_LEN + record.len());
    body.extend_from_slice(&salt);
    body.extend_from_slice(&RECORD_SIZE.to_be_bytes());
    body.push(u8::try_from(as_public.len()).unwrap_or(u8::MAX));
    body.extend_from_slice(as_public);
    body.extend_from_slice(&record);
    Ok(body)
}

/// The `Topic` of a message tagged `tag` (RFC 8030 §5.4): 32 base64url characters of the tag's SHA-256.
#[must_use]
pub fn topic(tag: &str) -> String {
    let hash = digest::digest(&digest::SHA256, tag.as_bytes());
    B64.encode(&hash.as_ref()[..TOPIC_LEN / 4 * 3])
}

/// `endpoint` as a URL the daemon pushes to (DMN-924): `https:`, or `http:` to a loopback host.
pub fn check_endpoint(endpoint: &str) -> Result<reqwest::Url, String> {
    let url = reqwest::Url::parse(endpoint)
        .map_err(|error| format!("the push endpoint `{endpoint}` is not a URL: {error}"))?;
    let host = url
        .host_str()
        .unwrap_or_default()
        .trim_start_matches('[')
        .trim_end_matches(']');
    let loopback = host == "localhost" || host.parse::<IpAddr>().is_ok_and(|ip| ip.is_loopback());
    match url.scheme() {
        "https" if !host.is_empty() => Ok(url),
        "http" if loopback => Ok(url),
        _ => Err(format!(
            "the push endpoint `{endpoint}` must be an https: URL (http: only to a loopback host)"
        )),
    }
}

/// The decoded keys of a subscription (DMN-924): `p256dh` an uncompressed P-256 point (65 bytes), `auth` 16 bytes,
/// both base64url.
pub fn decode_keys(p256dh: &str, auth: &str) -> Result<(Vec<u8>, Vec<u8>), String> {
    let point = B64
        .decode(p256dh)
        .ok()
        .filter(|key| key.len() == 65 && key[0] == 4)
        .ok_or("`keys.p256dh` must be an uncompressed P-256 key (65 bytes) in base64url")?;
    let secret = B64
        .decode(auth)
        .ok()
        .filter(|secret| secret.len() == 16)
        .ok_or("`keys.auth` must be a 16-byte secret in base64url")?;
    Ok((point, secret))
}

/// What became of one push.
enum Delivery {
    Delivered,
    Gone,
    Failed,
}

/// Sends pushes to the subscribed devices.
pub struct Pusher {
    http: reqwest::Client,
    key: VapidKey,
    store: Arc<Store>,
}

impl std::fmt::Debug for Pusher {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Pusher")
            .field("key", &self.key)
            .finish_non_exhaustive()
    }
}

impl Pusher {
    /// The pusher of the devices `store` keeps, with its VAPID key, generated and kept there the first time
    /// (DMN-920). Blocking.
    pub fn new(store: Arc<Store>) -> Result<Self, PushError> {
        let pkcs8 = match store.push_key()? {
            Some(pkcs8) => pkcs8,
            None => store.insert_push_key(&VapidKey::generate()?)?,
        };
        let http = reqwest::Client::builder()
            .user_agent(concat!("omfp/", env!("CARGO_PKG_VERSION")))
            .timeout(TIMEOUT)
            .build()
            .unwrap_or_default();
        Ok(Self {
            http,
            key: VapidKey::from_pkcs8(&pkcs8)?,
            store,
        })
    }

    /// The VAPID public key (PRT-241).
    #[must_use]
    pub fn public_key(&self) -> &str {
        self.key.public_key()
    }

    /// Pushes `message` with `urgency` to every subscribed device at once; answers how many push services took it.
    /// A device whose service answers 404 or 410 is dropped (DMN-923).
    pub async fn send(&self, message: &Message, urgency: Urgency) -> u32 {
        let store = Arc::clone(&self.store);
        let devices = match tokio::task::spawn_blocking(move || store.push_subscriptions()).await {
            Ok(Ok(devices)) => devices,
            Ok(Err(error)) => {
                warn!(%error, "cannot read the push subscriptions");
                return 0;
            }
            Err(error) => {
                warn!(%error, "cannot read the push subscriptions");
                return 0;
            }
        };
        if devices.is_empty() {
            return 0;
        }
        let payload = match serde_json::to_vec(message) {
            Ok(payload) => payload,
            Err(error) => {
                warn!(%error, "cannot encode the push message");
                return 0;
            }
        };
        let topic = message.tag.as_deref().map(topic);
        let deliveries = futures::future::join_all(
            devices
                .iter()
                .map(|device| self.deliver(device, &payload, urgency, topic.as_deref())),
        )
        .await;
        let mut delivered = 0;
        for (device, delivery) in devices.into_iter().zip(deliveries) {
            match delivery {
                Delivery::Delivered => delivered += 1,
                Delivery::Gone => {
                    let store = Arc::clone(&self.store);
                    let endpoint = device.endpoint;
                    let dropped = tokio::task::spawn_blocking(move || {
                        store.push_unsubscribe(&endpoint).map(|_| endpoint)
                    })
                    .await;
                    match dropped {
                        Ok(Ok(endpoint)) => info!(%endpoint, "push subscription gone: dropped"),
                        Ok(Err(error)) => warn!(%error, "cannot drop a gone push subscription"),
                        Err(error) => warn!(%error, "cannot drop a gone push subscription"),
                    }
                }
                Delivery::Failed => {}
            }
        }
        delivered
    }

    /// Pushes `payload` to one device.
    async fn deliver(
        &self,
        device: &PushSubscription,
        payload: &[u8],
        urgency: Urgency,
        topic: Option<&str>,
    ) -> Delivery {
        let request = check_endpoint(&device.endpoint)
            .map_err(PushError::Invalid)
            .and_then(|endpoint| {
                let (p256dh, auth) =
                    decode_keys(&device.p256dh, &device.auth).map_err(PushError::Invalid)?;
                let body = encrypt(&p256dh, &auth, payload)?;
                let authorization = self.key.authorization(&endpoint, SystemTime::now())?;
                let request = self
                    .http
                    .post(endpoint)
                    .header("Authorization", authorization)
                    .header("Content-Encoding", "aes128gcm")
                    .header("Content-Type", "application/octet-stream")
                    .header("TTL", TTL)
                    .header(
                        "Urgency",
                        match urgency {
                            Urgency::Normal => "normal",
                            Urgency::High => "high",
                        },
                    );
                Ok(match topic {
                    Some(topic) => request.header("Topic", topic),
                    None => request,
                }
                .body(body))
            });
        let request = match request {
            Ok(request) => request,
            Err(error) => {
                warn!(endpoint = %device.endpoint, %error, "cannot prepare a push");
                return Delivery::Failed;
            }
        };
        match request.send().await {
            Ok(response) if response.status().is_success() => Delivery::Delivered,
            Ok(response) if matches!(response.status().as_u16(), 404 | 410) => Delivery::Gone,
            Ok(response) => {
                let status = response.status();
                let text = response.text().await.unwrap_or_default();
                warn!(endpoint = %device.endpoint, %status, response = %text, "the push service refused a push");
                Delivery::Failed
            }
            Err(error) => {
                warn!(endpoint = %device.endpoint, %error, "cannot reach the push service");
                Delivery::Failed
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use ring::signature::{ECDSA_P256_SHA256_FIXED, UnparsedPublicKey};

    use super::*;

    /// A device's keys: its ephemeral ECDH key, the public half, and its authentication secret.
    fn device() -> (agreement::EphemeralPrivateKey, Vec<u8>, [u8; 16]) {
        let rng = SystemRandom::new();
        let private =
            agreement::EphemeralPrivateKey::generate(&agreement::ECDH_P256, &rng).unwrap();
        let public = private.compute_public_key().unwrap().as_ref().to_vec();
        let mut auth = [0; 16];
        rng.fill(&mut auth).unwrap();
        (private, public, auth)
    }

    /// What the device does with a push body (RFC 8291 §3.4, RFC 8188): the plaintext, padding delimiter removed;
    /// `None` when its keys do not open it.
    fn decrypt(
        private: agreement::EphemeralPrivateKey,
        ua_public: &[u8],
        auth: &[u8],
        body: &[u8],
    ) -> Option<Vec<u8>> {
        let (salt, rest) = body.split_at(16);
        let (rs, rest) = rest.split_at(4);
        assert_eq!(u32::from_be_bytes(rs.try_into().unwrap()), RECORD_SIZE);
        let key_len = usize::from(rest[0]);
        let (as_public, record) = rest[1..].split_at(key_len);
        let peer = agreement::UnparsedPublicKey::new(&agreement::ECDH_P256, as_public);
        let (cek, nonce) = agreement::agree_ephemeral(private, &peer, |ecdh| {
            content_keys(ecdh, auth, ua_public, as_public, salt).unwrap()
        })
        .unwrap();
        let key = aead::LessSafeKey::new(aead::UnboundKey::new(&aead::AES_128_GCM, &cek).unwrap());
        let mut record = record.to_vec();
        let plain = key
            .open_in_place(
                aead::Nonce::assume_unique_for_key(nonce),
                aead::Aad::empty(),
                &mut record,
            )
            .ok()?;
        assert_eq!(plain.last(), Some(&2), "the last record's delimiter");
        Some(plain[..plain.len() - 1].to_vec())
    }

    // spec: DMN-921
    #[test]
    fn the_device_decrypts_the_message_with_its_own_keys_only() {
        let (private, public, auth) = device();
        let message = br#"{"title":"Deploy","body":"needs you"}"#;

        let body = encrypt(&public, &auth, message).unwrap();
        let again = encrypt(&public, &auth, message).unwrap();

        assert_eq!(
            decrypt(private, &public, &auth, &body).as_deref(),
            Some(&message[..])
        );
        assert_eq!(body.len(), HEADER_LEN + message.len() + 1 + 16);
        assert_ne!(body[..16], again[..16], "a new salt per message");
        assert_ne!(
            body[21..86],
            again[21..86],
            "a new ephemeral key per message"
        );

        let (other, other_public, other_auth) = device();
        assert_eq!(
            decrypt(other, &other_public, &other_auth, &body),
            None,
            "another device cannot read it"
        );
    }

    // spec: DMN-921
    #[test]
    fn a_message_a_push_cannot_carry_or_a_bad_key_is_an_error() {
        let (_, public, auth) = device();

        assert!(encrypt(&public, &auth, &vec![b'x'; MAX_PLAINTEXT]).is_ok());
        assert!(encrypt(&public, &auth, &vec![b'x'; MAX_PLAINTEXT + 1]).is_err());
        assert!(
            encrypt(&[4; 65], &auth, b"{}").is_err(),
            "not a point of the curve"
        );
    }

    // spec: DMN-920, DMN-922
    #[test]
    fn the_vapid_jwt_is_signed_by_the_key_for_the_endpoints_origin() {
        let key = VapidKey::from_pkcs8(&VapidKey::generate().unwrap()).unwrap();
        let endpoint =
            reqwest::Url::parse("https://push.example.net:8443/wpush/v2/abc?x=1").unwrap();
        let now = UNIX_EPOCH + Duration::from_secs(1_799_999_999);

        let header = key.authorization(&endpoint, now).unwrap();

        let (token, public) = header
            .strip_prefix("vapid t=")
            .and_then(|rest| rest.split_once(", k="))
            .unwrap();
        assert_eq!(public, key.public_key());
        let public = B64.decode(public).unwrap();
        assert_eq!(
            (public.len(), public[0]),
            (65, 4),
            "an uncompressed P-256 point"
        );
        let (signed, signature) = token.rsplit_once('.').unwrap();
        UnparsedPublicKey::new(&ECDSA_P256_SHA256_FIXED, &public)
            .verify(signed.as_bytes(), &B64.decode(signature).unwrap())
            .expect("an ES256 signature by the VAPID key");
        let (head, claims) = signed.split_once('.').unwrap();
        let head: serde_json::Value = serde_json::from_slice(&B64.decode(head).unwrap()).unwrap();
        let claims: serde_json::Value =
            serde_json::from_slice(&B64.decode(claims).unwrap()).unwrap();
        assert_eq!(head, serde_json::json!({ "typ": "JWT", "alg": "ES256" }));
        assert_eq!(
            claims,
            serde_json::json!({
                "aud": "https://push.example.net:8443",
                "exp": 1_799_999_999 + 12 * 60 * 60,
                "sub": "https://github.com/aciceri/omfp",
            })
        );
    }

    // spec: DMN-922
    #[test]
    fn the_topic_is_short_base64url_and_the_same_for_the_same_tag() {
        let topic = topic("01JTHREAD");

        assert_eq!(topic.len(), TOPIC_LEN);
        assert!(
            topic
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_'),
            "{topic}"
        );
        assert_eq!(topic, super::topic("01JTHREAD"));
        assert_ne!(topic, super::topic("01JOTHER"));
    }

    // spec: DMN-924
    #[test]
    fn endpoints_are_https_or_loopback_http_and_keys_must_decode() {
        for endpoint in [
            "https://fcm.googleapis.com/fcm/send/abc",
            "http://127.0.0.1:4100/push/1",
            "http://[::1]:4100/push/1",
            "http://localhost:4100/push/1",
        ] {
            assert!(check_endpoint(endpoint).is_ok(), "{endpoint}");
        }
        for endpoint in [
            "http://push.example.net/1",
            "ftp://127.0.0.1/1",
            "not a url",
            "https://",
        ] {
            assert!(check_endpoint(endpoint).is_err(), "{endpoint}");
        }

        let (_, public, auth) = device();
        assert!(decode_keys(&B64.encode(&public), &B64.encode(auth)).is_ok());
        assert!(decode_keys(&B64.encode(&public[1..]), &B64.encode(auth)).is_err());
        assert!(decode_keys(&B64.encode(&public), &B64.encode(&auth[1..])).is_err());
        assert!(decode_keys("!!", &B64.encode(auth)).is_err());
    }
}
