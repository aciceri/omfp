//! Integration tests (L2) of notifications and Web Push (DMN-916..DMN-924, PRT-240..PRT-243): a daemon on port 0 with
//! the fake launcher, a loopback fake push service recording what it gets, and fake devices holding the keys a
//! browser's `PushManager` would, which decrypt what reaches them.

mod client;

use std::sync::{Arc, Mutex};

use axum::body::Bytes;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode, Uri};
use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD as B64;
use client::{Client, TestDaemon, WAIT};
use omfp_daemon::push::topic;
use ring::rand::{SecureRandom, SystemRandom};
use ring::signature::{ECDSA_P256_SHA256_FIXED, UnparsedPublicKey};
use ring::{aead, agreement, hkdf};
use serde_json::{Value, json};
use tokio::sync::watch;

/// One request the fake push service got.
#[derive(Debug, Clone)]
struct Received {
    path: String,
    headers: HeaderMap,
    body: Vec<u8>,
}

impl Received {
    fn header(&self, name: &str) -> &str {
        self.headers
            .get(name)
            .and_then(|value| value.to_str().ok())
            .unwrap_or_default()
    }
}

/// A push service on loopback: `/gone/…` answers 410 (the subscription expired), `/broken/…` 500, anything else 201.
#[derive(Clone)]
struct PushService {
    origin: String,
    received: Arc<Mutex<Vec<Received>>>,
    count: watch::Sender<usize>,
}

impl PushService {
    async fn start() -> Self {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let service = Self {
            origin: format!("http://{}", listener.local_addr().unwrap()),
            received: Arc::default(),
            count: watch::channel(0).0,
        };
        let app = axum::Router::new()
            .fallback(record)
            .with_state(service.clone());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        service
    }

    fn endpoint(&self, path: &str) -> String {
        format!("{}{path}", self.origin)
    }

    fn received(&self) -> Vec<Received> {
        self.received.lock().unwrap().clone()
    }

    /// Waits until `n` requests arrived.
    async fn wait_for(&self, n: usize) -> Vec<Received> {
        let mut count = self.count.subscribe();
        tokio::time::timeout(WAIT, count.wait_for(|count| *count >= n))
            .await
            .expect("timed out waiting for a push")
            .unwrap();
        self.received()
    }
}

async fn record(
    State(service): State<PushService>,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> StatusCode {
    let path = uri.path().to_owned();
    let status = if path.starts_with("/gone") {
        StatusCode::GONE
    } else if path.starts_with("/broken") {
        StatusCode::INTERNAL_SERVER_ERROR
    } else {
        StatusCode::CREATED
    };
    service.received.lock().unwrap().push(Received {
        path,
        headers,
        body: body.to_vec(),
    });
    service.count.send_modify(|count| *count += 1);
    status
}

/// A browser's push subscription: its ECDH key (good for one message: subscribe again for the next) and its
/// authentication secret.
struct Device {
    endpoint: String,
    key: Option<agreement::EphemeralPrivateKey>,
    public: Vec<u8>,
    auth: [u8; 16],
}

impl Device {
    fn new(endpoint: String) -> Self {
        let rng = SystemRandom::new();
        let key = agreement::EphemeralPrivateKey::generate(&agreement::ECDH_P256, &rng).unwrap();
        let public = key.compute_public_key().unwrap().as_ref().to_vec();
        let mut auth = [0; 16];
        rng.fill(&mut auth).unwrap();
        Self {
            endpoint,
            key: Some(key),
            public,
            auth,
        }
    }

    /// `push.subscribe`'s params, as `PushSubscription.toJSON()` gives them.
    fn subscription(&self, label: &str) -> Value {
        json!({
            "endpoint": self.endpoint,
            "keys": { "p256dh": B64.encode(&self.public), "auth": B64.encode(self.auth) },
            "label": label,
        })
    }

    /// Subscribes it through `client`.
    async fn subscribe(self, client: &mut Client, label: &str) -> Self {
        assert_eq!(
            client.ok("push.subscribe", self.subscription(label)).await,
            json!({})
        );
        self
    }

    /// What the service worker reads of a push body (RFC 8291, RFC 8188): the JSON message.
    fn open(&mut self, body: &[u8]) -> Value {
        struct Len(usize);
        impl hkdf::KeyType for Len {
            fn len(&self) -> usize {
                self.0
            }
        }
        fn expand<const L: usize>(prk: &hkdf::Prk, info: &[&[u8]]) -> [u8; L] {
            let mut out = [0; L];
            prk.expand(info, Len(L)).unwrap().fill(&mut out).unwrap();
            out
        }
        let (salt, rest) = body.split_at(16);
        assert_eq!(rest[..4], 4096_u32.to_be_bytes(), "the record size");
        let (server_key, record) = rest[5..].split_at(usize::from(rest[4]));
        let peer = agreement::UnparsedPublicKey::new(&agreement::ECDH_P256, server_key);
        let key = self.key.take().expect("one message per key");
        let ikm: [u8; 32] = agreement::agree_ephemeral(key, &peer, |ecdh| {
            let prk = hkdf::Salt::new(hkdf::HKDF_SHA256, &self.auth).extract(ecdh);
            expand(&prk, &[b"WebPush: info\0", &self.public, server_key])
        })
        .unwrap();
        let prk = hkdf::Salt::new(hkdf::HKDF_SHA256, salt).extract(&ikm);
        let cek: [u8; 16] = expand(&prk, &[b"Content-Encoding: aes128gcm\0"]);
        let nonce: [u8; 12] = expand(&prk, &[b"Content-Encoding: nonce\0"]);
        let key = aead::LessSafeKey::new(aead::UnboundKey::new(&aead::AES_128_GCM, &cek).unwrap());
        let mut record = record.to_vec();
        let plain = key
            .open_in_place(
                aead::Nonce::assume_unique_for_key(nonce),
                aead::Aad::empty(),
                &mut record,
            )
            .expect("the device's keys open it");
        let (delimiter, message) = plain.split_last().unwrap();
        assert_eq!(*delimiter, 2, "one last record");
        serde_json::from_slice(message).unwrap()
    }
}

/// A window's report saying whether it has the focus (PRT-122).
async fn report_focus(window: &mut Client, focused: bool) {
    window
        .ok(
            "widgets.report",
            json!({ "workspaceId": null, "views": null, "widgets": [], "window": { "focused": focused } }),
        )
        .await;
}

/// The next `window_request` frame's request.
async fn window_request(window: &mut Client) -> Value {
    loop {
        let frame = window.frame().await;
        if frame["type"] == "window_request" {
            return frame["request"].clone();
        }
    }
}

async fn create_thread(client: &mut Client, title: &str) -> String {
    let thread = client
        .ok(
            "threads.create",
            json!({ "workspace": { "new": {} }, "title": title }),
        )
        .await;
    let id = thread["id"].as_str().unwrap().to_owned();
    // The index has it: its next change is a notice's baseline.
    client.ok("threads.list", json!({})).await;
    id
}

/// Fails thread `id`'s next start through a prompt.
async fn fail(daemon: &TestDaemon, client: &mut Client, id: &str) {
    daemon.launcher.fail_next_launch("fatal: out of memory\n");
    let error = client
        .call("thread.prompt", json!({ "threadId": id, "text": "hello" }))
        .await
        .unwrap_err();
    assert_eq!(error["code"], "thread_failed");
}

/// Checks the VAPID `Authorization` of `push` against the daemon's `key` (RFC 8292) and the other headers.
fn assert_vapid(push: &Received, key: &str, origin: &str, urgency: &str) {
    let (token, k) = push
        .header("authorization")
        .strip_prefix("vapid t=")
        .and_then(|rest| rest.split_once(", k="))
        .unwrap_or_else(|| panic!("{:?}", push.headers));
    assert_eq!(k, key);
    let (signed, signature) = token.rsplit_once('.').unwrap();
    UnparsedPublicKey::new(&ECDSA_P256_SHA256_FIXED, B64.decode(key).unwrap())
        .verify(signed.as_bytes(), &B64.decode(signature).unwrap())
        .expect("signed by the daemon's VAPID key");
    let claims: Value =
        serde_json::from_slice(&B64.decode(signed.split_once('.').unwrap().1).unwrap()).unwrap();
    assert_eq!(claims["aud"], origin);
    assert_eq!(claims["sub"], "https://github.com/aciceri/omfp");
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs();
    let exp = claims["exp"].as_u64().unwrap();
    assert!(exp > now + 11 * 3600 && exp <= now + 12 * 3600, "{claims}");
    assert_eq!(push.header("content-encoding"), "aes128gcm");
    assert_eq!(push.header("ttl"), "86400");
    assert_eq!(push.header("urgency"), urgency);
}

// spec: PRT-241, PRT-242, PRT-243, DMN-920, DMN-924
#[tokio::test(flavor = "multi_thread")]
async fn devices_subscribe_once_per_endpoint_and_the_key_survives_a_restart() {
    let daemon = TestDaemon::start(&[]).await;
    let mut window = daemon.client("omfp/web").await;
    let key = window.ok("push.key", json!({})).await["publicKey"]
        .as_str()
        .unwrap()
        .to_owned();
    let point = B64.decode(&key).unwrap();
    assert_eq!(
        (point.len(), point[0]),
        (65, 4),
        "an uncompressed P-256 key"
    );

    let phone = Device::new("https://push.example.net/wpush/phone".to_owned());
    let laptop = Device::new("http://127.0.0.1:9/push/laptop".to_owned());
    for (params, reason) in [
        (
            Device::new("http://push.example.net/x".to_owned()).subscription("plain http"),
            "https:",
        ),
        (
            json!({ "endpoint": phone.endpoint, "keys": { "p256dh": "AAAA", "auth": B64.encode(phone.auth) } }),
            "p256dh",
        ),
        (
            json!({ "endpoint": phone.endpoint, "keys": { "p256dh": B64.encode(&phone.public), "auth": "AAAA" } }),
            "auth",
        ),
    ] {
        let error = window.call("push.subscribe", params).await.unwrap_err();
        assert_eq!(error["code"], "bad_request");
        assert!(
            error["message"].as_str().unwrap().contains(reason),
            "{error}"
        );
    }
    assert_eq!(
        window.ok("push.devices", json!({})).await,
        json!({ "devices": [] })
    );

    let phone = phone.subscribe(&mut window, "Pixel").await;
    let laptop = laptop.subscribe(&mut window, "Firefox").await;
    phone.subscribe(&mut window, "Pixel 9").await;
    let devices = window.ok("push.devices", json!({})).await["devices"].clone();
    let listed: Vec<(&str, &str)> = devices
        .as_array()
        .unwrap()
        .iter()
        .map(|device| {
            (
                device["endpoint"].as_str().unwrap(),
                device["label"].as_str().unwrap(),
            )
        })
        .collect();
    assert_eq!(
        listed,
        [
            (laptop.endpoint.as_str(), "Firefox"),
            ("https://push.example.net/wpush/phone", "Pixel 9"),
        ],
        "the newest first; the same endpoint again replaces it"
    );
    assert!(devices[0]["createdAt"].as_i64().unwrap() > 0);

    assert_eq!(
        window
            .ok("push.unsubscribe", json!({ "endpoint": laptop.endpoint }))
            .await,
        json!({})
    );
    assert_eq!(
        window
            .ok(
                "push.unsubscribe",
                json!({ "endpoint": "https://unknown.example/1" })
            )
            .await,
        json!({}),
        "an unknown endpoint is no error"
    );

    let daemon = daemon.restart().await;
    let mut window = daemon.client("omfp/web").await;
    assert_eq!(
        window.ok("push.key", json!({})).await["publicKey"],
        key.as_str(),
        "generated once, kept in the store"
    );
    assert_eq!(
        window.ok("push.devices", json!({})).await["devices"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
}

// spec: PRT-240, DMN-918, DMN-921, DMN-922
#[tokio::test(flavor = "multi_thread")]
async fn without_a_window_notify_send_pushes_an_encrypted_message_to_every_device() {
    let daemon = TestDaemon::start(&[]).await;
    let service = PushService::start().await;
    let mut script = daemon.client("script/ci").await;
    let key = script.ok("push.key", json!({})).await["publicKey"]
        .as_str()
        .unwrap()
        .to_owned();
    let mut phone = Device::new(service.endpoint("/push/phone"))
        .subscribe(&mut script, "phone")
        .await;

    let sent = script
        .ok(
            "notify.send",
            json!({ "title": " Deploy ", "body": "Needs your OK", "threadId": "01JTHREAD" }),
        )
        .await;

    assert_eq!(sent, json!({ "window": false, "devices": 1 }));
    let received = service.received();
    assert_eq!(received.len(), 1);
    assert_eq!(received[0].path, "/push/phone");
    assert_vapid(&received[0], &key, &service.origin, "normal");
    assert_eq!(received[0].header("topic"), topic("01JTHREAD"));
    assert_eq!(
        phone.open(&received[0].body),
        json!({
            "title": "Deploy", "body": "Needs your OK", "tag": "01JTHREAD", "url": "/#thread=01JTHREAD",
            "threadId": "01JTHREAD",
        })
    );

    let mut phone = Device::new(phone.endpoint)
        .subscribe(&mut script, "phone")
        .await;
    let sent = script
        .ok(
            "notify.send",
            json!({ "title": "Inbox", "body": "3 new messages", "url": "/app/Home/messaggi", "tag": "inbox", "urgency": "high" }),
        )
        .await;
    assert_eq!(sent, json!({ "window": false, "devices": 1 }));
    let received = service.received();
    assert_vapid(&received[1], &key, &service.origin, "high");
    assert_eq!(received[1].header("topic"), topic("inbox"));
    assert_eq!(
        phone.open(&received[1].body),
        json!({ "title": "Inbox", "body": "3 new messages", "tag": "inbox", "url": "/app/Home/messaggi" })
    );

    for (params, reason) in [
        (json!({ "title": " ", "body": "x" }), "title"),
        (json!({ "title": "x".repeat(101), "body": "x" }), "title"),
        (json!({ "title": "x", "body": "x".repeat(501) }), "body"),
        (
            json!({ "title": "x", "body": "x", "url": "//evil.example" }),
            "url",
        ),
        (
            json!({ "title": "x", "body": "x", "url": "app/Home" }),
            "url",
        ),
        (
            json!({ "title": "x", "body": "x", "tag": "t".repeat(65) }),
            "tag",
        ),
    ] {
        let error = script.call("notify.send", params).await.unwrap_err();
        assert_eq!(error["code"], "bad_request");
        assert!(
            error["message"].as_str().unwrap().contains(reason),
            "{error}"
        );
    }
    assert_eq!(service.received().len(), 2, "a refused call pushes nothing");
}

// spec: PRT-240, DMN-918
#[tokio::test(flavor = "multi_thread")]
async fn a_focused_window_gets_the_notice_and_the_devices_only_high_urgency() {
    let daemon = TestDaemon::start(&[]).await;
    let service = PushService::start().await;
    let mut script = daemon.client("script/ci").await;

    let error = script
        .call("notify.send", json!({ "title": "Deploy", "body": "Done" }))
        .await
        .unwrap_err();
    assert_eq!(error["code"], "not_found", "neither a window nor a device");
    assert!(
        error["message"]
            .as_str()
            .unwrap()
            .contains("nobody was notified"),
        "{error}"
    );

    Device::new(service.endpoint("/push/phone"))
        .subscribe(&mut script, "phone")
        .await;
    let mut background = daemon.client("omfp/web").await;
    report_focus(&mut background, true).await;
    report_focus(&mut background, false).await;
    let mut window = daemon.client("omfp/web").await;
    report_focus(&mut window, true).await;

    let sent = script
        .ok(
            "notify.send",
            json!({ "title": "Deploy", "body": "Done", "threadId": "01JTHREAD", "url": "/app/Home" }),
        )
        .await;
    assert_eq!(sent, json!({ "window": true, "devices": 0 }));
    let request = window_request(&mut window).await;
    assert_eq!(
        (
            &request["kind"],
            &request["threadId"],
            &request["title"],
            &request["body"],
            &request["url"],
            &request["tag"]
        ),
        (
            &json!("notify"),
            &json!("01JTHREAD"),
            &json!("Deploy"),
            &json!("Done"),
            &json!("/app/Home"),
            &json!("01JTHREAD")
        ),
        "{request}"
    );
    assert_eq!(service.received().len(), 0, "the user is at a window");

    let sent = script
        .ok(
            "notify.send",
            json!({ "title": "Prod is down", "body": "Look now", "urgency": "high" }),
        )
        .await;
    assert_eq!(sent, json!({ "window": true, "devices": 1 }));
    assert_eq!(service.received()[0].header("urgency"), "high");
    assert_eq!(window_request(&mut window).await["title"], "Prod is down");

    report_focus(&mut window, false).await;
    let sent = script
        .ok("notify.send", json!({ "title": "Deploy", "body": "Done" }))
        .await;
    assert_eq!(
        sent,
        json!({ "window": true, "devices": 1 }),
        "no window has the focus: the last focused one and the devices"
    );
    assert_eq!(window_request(&mut window).await["title"], "Deploy");
    assert_eq!(
        background.take_buffered(),
        Vec::<Value>::new(),
        "only the most recently focused window"
    );
}

// spec: DMN-923
#[tokio::test(flavor = "multi_thread")]
async fn a_gone_device_is_dropped_and_a_failing_one_kept() {
    let daemon = TestDaemon::start(&[]).await;
    let service = PushService::start().await;
    let mut script = daemon.client("script/ci").await;
    for path in ["/gone/old", "/broken/flaky", "/push/phone"] {
        Device::new(service.endpoint(path))
            .subscribe(&mut script, path)
            .await;
    }

    let sent = script
        .ok("notify.send", json!({ "title": "Deploy", "body": "Done" }))
        .await;

    assert_eq!(sent, json!({ "window": false, "devices": 1 }));
    assert_eq!(service.received().len(), 3);
    let devices = script.ok("push.devices", json!({})).await;
    let mut endpoints: Vec<&str> = devices["devices"]
        .as_array()
        .unwrap()
        .iter()
        .map(|device| device["endpoint"].as_str().unwrap())
        .collect();
    endpoints.sort_unstable();
    assert_eq!(
        endpoints,
        [
            service.endpoint("/broken/flaky"),
            service.endpoint("/push/phone")
        ]
    );

    script
        .ok(
            "push.unsubscribe",
            json!({ "endpoint": service.endpoint("/push/phone") }),
        )
        .await;
    let error = script
        .call("notify.send", json!({ "title": "Deploy", "body": "Done" }))
        .await
        .unwrap_err();
    assert_eq!(
        error["code"], "not_found",
        "no window and no device took it"
    );
}

// spec: DMN-916
#[tokio::test(flavor = "multi_thread")]
async fn a_thread_notice_is_pushed_only_while_no_window_has_the_focus() {
    let daemon = TestDaemon::start(&[]).await;
    let service = PushService::start().await;
    let mut script = daemon.client("script/ci").await;
    let mut phone = Device::new(service.endpoint("/push/phone"))
        .subscribe(&mut script, "phone")
        .await;
    let thread = create_thread(&mut script, "Checkout v2").await;

    fail(&daemon, &mut script, &thread).await;

    let received = service.wait_for(1).await;
    assert_eq!(received[0].header("urgency"), "normal");
    assert_eq!(received[0].header("topic"), topic(&thread));
    assert_eq!(
        phone.open(&received[0].body),
        json!({
            "title": "Checkout v2", "body": "failed", "tag": thread, "url": format!("/#thread={thread}"),
            "threadId": thread,
        })
    );

    let mut window = daemon.client("omfp/web").await;
    report_focus(&mut window, true).await;
    let other = create_thread(&mut script, "Billing").await;
    fail(&daemon, &mut script, &other).await;
    script.ok("threads.list", json!({})).await;
    report_focus(&mut window, false).await;
    script
        .ok(
            "notify.send",
            json!({ "title": "Marker", "body": "after", "tag": "marker" }),
        )
        .await;
    let topics: Vec<String> = service
        .received()
        .iter()
        .map(|push| push.header("topic").to_owned())
        .collect();
    assert_eq!(
        topics,
        [topic(&thread), topic("marker")],
        "no push for the thread that failed while a window had the focus"
    );
}

// spec: DMN-919
#[tokio::test(flavor = "multi_thread")]
async fn notifications_never_push_nothing() {
    let config = tempfile::tempdir().unwrap();
    let file = config.path().join("config.toml");
    std::fs::write(&file, "[ui]\nnotifications = \"never\"\n").unwrap();
    let daemon = TestDaemon::start(&["--config", file.to_str().unwrap()]).await;
    let service = PushService::start().await;
    let mut script = daemon.client("script/ci").await;
    Device::new(service.endpoint("/push/phone"))
        .subscribe(&mut script, "phone")
        .await;
    let thread = create_thread(&mut script, "Checkout v2").await;

    fail(&daemon, &mut script, &thread).await;
    script.ok("threads.list", json!({})).await;
    let error = script
        .call(
            "notify.send",
            json!({ "title": "Prod is down", "body": "Look now", "urgency": "high" }),
        )
        .await
        .unwrap_err();

    assert_eq!(error["code"], "not_found");
    assert_eq!(service.received().len(), 0);
    let mut window = daemon.client("omfp/web").await;
    report_focus(&mut window, false).await;
    assert_eq!(
        script
            .ok(
                "notify.send",
                json!({ "title": "Prod is down", "body": "Look now", "urgency": "high" })
            )
            .await,
        json!({ "window": true, "devices": 0 }),
        "the windows still show it"
    );
    assert_eq!(service.received().len(), 0);
}
