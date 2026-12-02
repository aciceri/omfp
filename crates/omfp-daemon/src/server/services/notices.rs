//! Notifications that reach the user wherever they are (DMN-916..DMN-919, PRT-240..PRT-243): with a focused omfp
//! window a notice there; otherwise a system notification in the most recently focused window and a Web Push to every
//! subscribed device (`crate::push`). `notify.send` is the one way agents, widgets, init files, jobs and scripts
//! notify; `omfp_notify` reaches the same pushes through [`NotifyHost`]; the thread notices the windows show (UI-096)
//! are detected here too, on every index refresh, and pushed while no window has the focus. `[ui] notifications =
//! "never"` pushes nothing.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use omfp_core::ProcessState;
use omfp_protocol::{
    ErrorBody, NotificationMode, NotifySendParams, NotifySent, PushDevice, PushDevices, PushKey,
    PushSubscribeParams, PushUnsubscribeParams, ThreadSummary, Urgency, WindowRequest,
};
use tokio::runtime::Handle;
use tracing::warn;

use super::windows::Windows;
use super::{Services, SettingsState, blocking, lock};
use crate::host_tools::{MAX_NOTIFY_BODY_CHARS, MAX_NOTIFY_TITLE_CHARS, NotifyHost};
use crate::push::{self, Message, Pusher, thread_url};
use crate::server::convert::{bad_request, conflict, not_found};
use crate::store::{PushSubscription, now_ms};

/// The longest `tag` of `notify.send` (DMN-918), in characters.
const MAX_TAG_CHARS: usize = 64;
/// The longest device label `push.devices` keeps, in characters.
const MAX_LABEL_CHARS: usize = 200;
/// The title of a thread without one, as the windows show it.
const UNTITLED: &str = "New thread";

/// Where notifications go besides the windows: the devices, while no window has the focus (DMN-916..DMN-919).
pub(super) struct Notices {
    windows: Arc<Windows>,
    settings: Arc<Mutex<SettingsState>>,
    pusher: Arc<Pusher>,
    runtime: Handle,
}

impl Notices {
    /// Notices over the windows, the UI settings and `pusher`; `omfp_notify`'s pushes run on the current runtime.
    pub(super) fn new(
        windows: Arc<Windows>,
        settings: Arc<Mutex<SettingsState>>,
        pusher: Pusher,
    ) -> Self {
        Self {
            windows,
            settings,
            pusher: Arc::new(pusher),
            runtime: Handle::current(),
        }
    }

    /// Whether a notification with `urgency` goes to the devices: never with `[ui] notifications = "never"`
    /// (DMN-919), else while no window has the focus or with `urgency` high (DMN-916..DMN-918).
    fn pushes(&self, urgency: Urgency) -> bool {
        let never = lock(&self.settings).settings.ui.notifications == Some(NotificationMode::Never);
        !never && (urgency == Urgency::High || !self.windows.any_focused())
    }

    /// Pushes `message` when [`Self::pushes`] says so; answers how many devices got it.
    async fn deliver(&self, message: &Message, urgency: Urgency) -> u32 {
        if self.pushes(urgency) {
            self.pusher.send(message, urgency).await
        } else {
            0
        }
    }
}

impl NotifyHost for Notices {
    fn focused_window(&self, thread_id: &str, title: &str, body: &str) -> Result<bool, String> {
        self.windows.notify_focused(WindowRequest::Notify {
            thread_id: Some(thread_id.to_owned()),
            title: title.to_owned(),
            body: body.to_owned(),
            url: None,
            tag: None,
        })
    }

    fn push(&self, thread_id: &str, title: &str, body: &str, urgency: Urgency) -> u32 {
        let message = Message::about_thread(thread_id, title, body);
        // An `omp-rpc` handler thread, outside the runtime.
        self.runtime.block_on(self.deliver(&message, urgency))
    }
}

/// The notice a thread summary change deserves, as the windows detect it (UI-096): the thread starts needing the
/// user, its process fails, or it settles while running and not needing the user.
fn change(before: &ThreadSummary, after: &ThreadSummary) -> Option<&'static str> {
    let failed = |thread: &ThreadSummary| matches!(thread.process, ProcessState::Failed { .. });
    if after.needs_attention && !before.needs_attention {
        Some("needs you")
    } else if failed(after) && !failed(before) {
        Some("failed")
    } else if after.settled
        && !before.settled
        && matches!(after.process, ProcessState::Running)
        && !after.needs_attention
    {
        Some("finished its turn")
    } else {
        None
    }
}

/// The thread notices from `previous` to `next` (DMN-916): threads new to `next` have no baseline, archived ones
/// none.
pub(super) fn thread_notices(previous: &[ThreadSummary], next: &[ThreadSummary]) -> Vec<Message> {
    let before: HashMap<&str, &ThreadSummary> = previous
        .iter()
        .map(|thread| (thread.id.as_str(), thread))
        .collect();
    next.iter()
        .filter(|thread| thread.archived_at.is_none())
        .filter_map(|thread| {
            let body = change(before.get(thread.id.as_str())?, thread)?;
            let title = if thread.title.trim().is_empty() {
                UNTITLED
            } else {
                &thread.title
            };
            Some(Message::about_thread(&thread.id, title, body))
        })
        .collect()
}

/// `value` trimmed: not blank, at most `max` characters (DMN-918).
fn bounded(value: &str, key: &str, max: usize) -> Result<String, ErrorBody> {
    let text = value.trim();
    if text.is_empty() {
        return Err(bad_request(format!("`{key}` must not be blank")));
    }
    if text.chars().count() > max {
        return Err(bad_request(format!(
            "`{key}` must be at most {max} characters"
        )));
    }
    Ok(text.to_owned())
}

/// `url` if it is a path of the UI: one `/`, then no second `/` or `\` (DMN-918), so it never leaves the daemon's
/// origin.
fn ui_path(url: String) -> Result<String, ErrorBody> {
    match url.strip_prefix('/') {
        Some(rest) if !rest.starts_with(['/', '\\']) => Ok(url),
        _ => Err(bad_request(format!(
            "`url` must be a path of the omfp UI starting with one `/` (e.g. /app/Home), not `{url}`"
        ))),
    }
}

impl Services {
    /// Pushes the thread notices of an index refresh while no window has the focus (DMN-916), without holding the
    /// refresh up.
    pub(super) fn push_thread_notices(&self, notices: Vec<Message>) {
        if notices.is_empty() || !self.notices.pushes(Urgency::Normal) {
            return;
        }
        let pusher = Arc::clone(&self.notices.pusher);
        tokio::spawn(async move {
            for message in notices {
                pusher.send(&message, Urgency::Normal).await;
            }
        });
    }

    /// `push.key` (PRT-241): the VAPID public key (DMN-920).
    pub fn push_key(&self) -> PushKey {
        PushKey {
            public_key: self.notices.pusher.public_key().to_owned(),
        }
    }

    /// `push.subscribe` (PRT-242): keeps a device's subscription, replacing the one of the same endpoint; an endpoint
    /// or keys the daemon cannot push to are `bad_request` (DMN-924).
    pub async fn push_subscribe(&self, params: PushSubscribeParams) -> Result<(), ErrorBody> {
        push::check_endpoint(&params.endpoint).map_err(bad_request)?;
        push::decode_keys(&params.keys.p256dh, &params.keys.auth).map_err(bad_request)?;
        let subscription = PushSubscription {
            endpoint: params.endpoint,
            p256dh: params.keys.p256dh,
            auth: params.keys.auth,
            label: params
                .label
                .map(|label| {
                    label
                        .trim()
                        .chars()
                        .take(MAX_LABEL_CHARS)
                        .collect::<String>()
                })
                .filter(|label| !label.is_empty()),
            created_at: now_ms(),
        };
        let store = Arc::clone(&self.store);
        blocking(move || store.push_subscribe(&subscription).map_err(ErrorBody::from)).await
    }

    /// `push.unsubscribe` (PRT-242): forgets a device; an unknown endpoint is no error.
    pub async fn push_unsubscribe(&self, params: PushUnsubscribeParams) -> Result<(), ErrorBody> {
        let store = Arc::clone(&self.store);
        blocking(move || {
            store
                .push_unsubscribe(&params.endpoint)
                .map(drop)
                .map_err(ErrorBody::from)
        })
        .await
    }

    /// `push.devices` (PRT-243): the subscribed devices, the newest first.
    pub async fn push_devices(&self) -> Result<PushDevices, ErrorBody> {
        let store = Arc::clone(&self.store);
        let subscriptions =
            blocking(move || store.push_subscriptions().map_err(ErrorBody::from)).await?;
        Ok(PushDevices {
            devices: subscriptions
                .into_iter()
                .map(|subscription| PushDevice {
                    endpoint: subscription.endpoint,
                    label: subscription.label,
                    created_at: subscription.created_at,
                })
                .collect(),
        })
    }

    /// `notify.send` (PRT-240, DMN-918): a `notify` window request to the focused window, else the most recently
    /// focused one, and a push to every device while no window has the focus or with `urgency` high; an error when
    /// neither a window nor a device got it.
    pub async fn notify_send(&self, params: NotifySendParams) -> Result<NotifySent, ErrorBody> {
        let title = bounded(&params.title, "title", MAX_NOTIFY_TITLE_CHARS)?;
        let body = bounded(&params.body, "body", MAX_NOTIFY_BODY_CHARS)?;
        let url = params.url.map(ui_path).transpose()?;
        let tag = params
            .tag
            .map(|tag| bounded(&tag, "tag", MAX_TAG_CHARS))
            .transpose()?;
        let thread_id = params
            .thread_id
            .map(|id| id.trim().to_owned())
            .filter(|id| !id.is_empty());
        let tag = tag.or_else(|| thread_id.clone());
        let urgency = params.urgency.unwrap_or_default();
        let message = Message {
            title: title.clone(),
            body: body.clone(),
            tag: tag.clone(),
            url: url.clone().or_else(|| thread_id.as_deref().map(thread_url)),
            thread_id: thread_id.clone(),
        };
        let window = self.notices.windows.notify_focused(WindowRequest::Notify {
            thread_id,
            title,
            body,
            url,
            tag,
        });
        let devices = self.notices.deliver(&message, urgency).await;
        match window {
            Ok(window) if window || devices > 0 => Ok(NotifySent { window, devices }),
            Err(error) if devices > 0 => {
                warn!(%error, "an omfp window could not take a notification");
                Ok(NotifySent {
                    window: false,
                    devices,
                })
            }
            Ok(_) => Err(not_found(
                "nobody was notified: no omfp window is open and no device got the push (push.devices lists the \
                 subscribed ones)",
            )),
            Err(error) => Err(conflict(error)),
        }
    }
}

#[cfg(test)]
mod tests {
    use omfp_protocol::{CreatedBy, Provenance, TitleSource};

    use super::*;

    fn summary(id: &str, title: &str) -> ThreadSummary {
        ThreadSummary {
            id: id.to_owned(),
            title: title.to_owned(),
            title_source: TitleSource::Set,
            workspace_id: "01WS".to_owned(),
            process: ProcessState::Running,
            settled: false,
            needs_attention: false,
            restart_pending: Vec::new(),
            interrupted_at: None,
            provenance: Provenance {
                created_by: CreatedBy::User,
                client: None,
            },
            created_at: 1,
            updated_at: 1,
            archived_at: None,
            position: 0,
            forked_from: None,
        }
    }

    fn failed() -> ProcessState {
        ProcessState::Failed {
            message: "exited".to_owned(),
            exit_code: Some(1),
            stderr_tail: String::new(),
        }
    }

    // spec: DMN-916
    #[test]
    fn thread_notices_are_the_windows_own() {
        let before = vec![
            summary("01ASK", "Deploy"),
            summary("01FAIL", "Build"),
            summary("01DONE", ""),
            summary("01STOP", "Stopped"),
            summary("01OLD", "Archived"),
            summary("01SAME", "Same"),
        ];
        let mut after = before.clone();
        after[0].needs_attention = true;
        after[1].process = failed();
        after[2].settled = true;
        after[3].settled = true;
        after[3].process = ProcessState::Stopped;
        after[4].needs_attention = true;
        after[4].archived_at = Some(2);
        after.push(ThreadSummary {
            needs_attention: true,
            ..summary("01NEW", "New")
        });

        let notices: Vec<(String, String, String)> = thread_notices(&before, &after)
            .into_iter()
            .map(|message| {
                assert_eq!(message.tag, message.thread_id, "tagged with the thread");
                assert_eq!(
                    message.url,
                    message.thread_id.as_deref().map(thread_url),
                    "opening the thread"
                );
                (message.thread_id.unwrap(), message.title, message.body)
            })
            .collect();

        assert_eq!(
            notices,
            [
                ("01ASK".into(), "Deploy".into(), "needs you".into()),
                ("01FAIL".into(), "Build".into(), "failed".into()),
                ("01DONE".into(), UNTITLED.into(), "finished its turn".into()),
            ],
            "a stopped thread that settles, an archived one and one without a baseline say nothing"
        );
        assert_eq!(thread_notices(&after, &after), Vec::new(), "no change");

        let mut waiting = after.clone();
        waiting[2].settled = false;
        let mut settled_asking = waiting.clone();
        settled_asking[2].settled = true;
        settled_asking[2].needs_attention = true;
        let bodies: Vec<String> = thread_notices(&waiting, &settled_asking)
            .into_iter()
            .map(|message| message.body)
            .collect();
        assert_eq!(
            bodies,
            ["needs you"],
            "settling while needing the user is no finished turn"
        );
    }

    // spec: DMN-918
    #[test]
    fn a_url_is_a_path_of_the_ui() {
        for url in ["/", "/app/Home/messaggi", "/#thread=01TH", "/?q=a//b"] {
            assert_eq!(ui_path(url.to_owned()).ok().as_deref(), Some(url));
        }
        for url in [
            "",
            "app/Home",
            "//evil.example/x",
            "/\\evil.example",
            "https://evil.example/",
        ] {
            assert!(ui_path(url.to_owned()).is_err(), "{url}");
        }
    }
}
