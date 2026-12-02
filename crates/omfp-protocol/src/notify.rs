//! Notifications that reach the user wherever they are: `notify.send` (the one way agents, widgets, jobs and scripts
//! notify, PRT-240) and the devices the daemon pushes them to over Web Push (`push.*`, PRT-241..PRT-243).

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

/// How pressing a notification is: `normal` reaches the phones only while no omfp window has the focus, `high`
/// always (PRT-240).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum Urgency {
    #[default]
    Normal,
    High,
}

/// `notify.send` params (PRT-240): text only; a press opens `url` (a path of the daemon's UI, e.g.
/// `/app/Home/messaggi`), else the thread `threadId`, else the window.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct NotifySendParams {
    /// At most 100 characters.
    pub title: String,
    /// At most 500 characters.
    pub body: String,
    /// The thread it is about: pressing the notification selects it.
    pub thread_id: Option<String>,
    /// Where pressing the notification goes: a path of the daemon's UI starting with `/`.
    pub url: Option<String>,
    /// A newer notification with the same tag replaces this one, on every device.
    pub tag: Option<String>,
    pub urgency: Option<Urgency>,
}

/// What `notify.send` reached (PRT-240): an omfp window, and how many devices the push went to.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct NotifySent {
    /// An omfp window shows it (a notice, or a system notification while it has no focus).
    pub window: bool,
    /// The devices the push was sent to.
    pub devices: u32,
}

/// `push.key` result (PRT-241): the daemon's VAPID public key, the uncompressed P-256 point in unpadded base64url,
/// the `applicationServerKey` of `PushManager.subscribe`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PushKey {
    pub public_key: String,
}

/// A push subscription's keys, as `PushSubscription.toJSON().keys` gives them (unpadded base64url).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PushSubscriptionKeys {
    /// The device's P-256 public key, uncompressed.
    pub p256dh: String,
    /// The device's 16-byte authentication secret.
    pub auth: String,
}

/// `push.subscribe` params (PRT-242): a device's push subscription; the same endpoint again replaces it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PushSubscribeParams {
    /// The push service's URL for this device (`https:`).
    pub endpoint: String,
    pub keys: PushSubscriptionKeys,
    /// What the device is, for `push.devices` (e.g. the browser's user agent).
    pub label: Option<String>,
}

/// `push.unsubscribe` params (PRT-242).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PushUnsubscribeParams {
    pub endpoint: String,
}

/// A device the daemon pushes to (PRT-243).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PushDevice {
    pub endpoint: String,
    pub label: Option<String>,
    /// When it subscribed, in milliseconds since the epoch.
    pub created_at: i64,
}

/// `push.devices` result (PRT-243), the newest first.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PushDevices {
    pub devices: Vec<PushDevice>,
}
