//! Live voice relay (DMN-100..114): one session per thread, opened on the client's peer (`live_connect`) or on the
//! daemon machine (`live_start`), owned by the connection that opened it; what was said stays in the thread, and a
//! session nobody talks to ends.

use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::Duration;

use omfp_core::{LiveOwner, ThreadEvent, live_error_message};
use omfp_protocol::LiveVoice;
use omp_rpc::{
    LiveConnectCommand, LiveConnectResult, LiveLevelsEvent, LiveMuteCommand, LivePhase,
    LiveStartCommand, LiveStartResult, PromptCommand,
};
use serde_json::Value;
use tokio::sync::broadcast;
use tokio::time::Instant;
use tracing::{info, warn};

use super::{Actor, Result, Supervisor, SupervisorError, VoiceSlot, blocking, lock};
use crate::agent::OmpCall;

/// omp's `live_connect`/`live_start` failures that come before a session exists: no `live_end` follows them (S-09).
const LIVE_NOT_STARTED: &[&str] = &[
    "live_connect requires a non-empty sdpOffer",
    "End dictation before starting live voice",
    "Session is changing or shutting down",
    "A live session is already active",
];

/// omp's `live_mute` failure without a session.
const LIVE_NO_SESSION: &str = "No live session is active";

/// How long a live session may go without a word spoken and without delegated work before the daemon ends it
/// (DMN-114).
pub(super) const LIVE_SILENCE: Duration = Duration::from_mins(10);

impl Supervisor {
    /// Starts a live voice session for `owner` on the client's peer (DMN-100), speaking with `voice` when given
    /// (DMN-112). Returns omp's SDP answer once the call is signaled, and the prompt and `<about>` section as the
    /// window appends them to the session (DMN-118).
    pub async fn live_connect(
        &self,
        id: &str,
        owner: LiveOwner,
        sdp_offer: String,
        voice: Option<LiveVoice>,
    ) -> Result<(LiveConnectResult, Vec<String>)> {
        if sdp_offer.trim().is_empty() {
            return Err(SupervisorError::EmptyOffer);
        }
        let (answer, identity) = self
            .open_live(id, owner, |instructions| {
                OmpCall::LiveConnect(LiveConnectCommand {
                    sdp_offer,
                    voice: voice.map(|voice| voice.as_str().to_owned()),
                    instructions: Some(instructions),
                })
            })
            .await?;
        let answer = serde_json::from_value(answer).map_err(|error| {
            SupervisorError::Internal(format!("unexpected live_connect answer: {error}"))
        })?;
        let context = crate::live_context::window_context(
            &identity,
            &crate::live_context::LiveUser::from_env(),
        );
        Ok((answer, context))
    }

    /// Starts a live voice session for `owner` on the daemon machine's microphone and speakers (DMN-109), speaking
    /// with `voice` when given (DMN-112). Returns the voice once omp records.
    pub async fn live_start(
        &self,
        id: &str,
        owner: LiveOwner,
        voice: Option<LiveVoice>,
    ) -> Result<String> {
        let (answer, _) = self
            .open_live(id, owner, |instructions| {
                OmpCall::LiveStart(LiveStartCommand {
                    voice: voice.map(|voice| voice.as_str().to_owned()),
                    instructions: Some(instructions),
                })
            })
            .await?;
        serde_json::from_value::<LiveStartResult>(answer)
            .map(|started| started.voice)
            .map_err(|error| {
                SupervisorError::Internal(format!("unexpected live_start answer: {error}"))
            })
    }

    /// omp's `live_levels` of the thread's `live_start` sessions, which never reach its log (DMN-110).
    pub async fn live_levels(&self, id: &str) -> Result<broadcast::Receiver<LiveLevelsEvent>> {
        Ok(self.actor(id).await?.levels.subscribe())
    }

    /// Opens the thread's one live session (DMN-101) for `owner`: starts omp when needed, records the owner as a
    /// `live_session` event, then sends omp the command `call` builds from the live instructions (DMN-105). Returns
    /// omp's answer and the instructions' prompt and `<about>` section (DMN-118).
    async fn open_live(
        &self,
        id: &str,
        owner: LiveOwner,
        call: impl FnOnce(String) -> OmpCall,
    ) -> Result<(Value, String)> {
        let actor = self.actor(id).await?;
        let slot = self.inner.voice_ids.fetch_add(1, Ordering::SeqCst);
        {
            let mut voice = lock(&actor.voice);
            if let Some(active) = &*voice {
                return Err(SupervisorError::LiveActive {
                    client: active.owner.client.clone(),
                });
            }
            *voice = Some(VoiceSlot {
                id: slot,
                owner: owner.clone(),
                heard: Instant::now(),
            });
        }
        let (process, title, about) = async {
            let process = self.ensure_running(&actor).await?;
            let id = id.to_owned();
            let (thread, view) = self
                .stores(move |inner| {
                    let thread = inner.threads.get(&id)?;
                    let (view, _) = inner.workspaces.rescan(&thread.workspace_id)?;
                    Ok::<_, SupervisorError>((thread, view))
                })
                .await?;
            let about = crate::live_context::About {
                workspace: view.workspace.name,
                folder: view.workspace.path,
                folders: view.folders.into_iter().map(|folder| folder.name).collect(),
                model: thread.model,
            };
            Ok::<_, SupervisorError>((process, thread.title, about))
        }
        .await
        .inspect_err(|_| {
            actor.release_voice(slot);
        })?;
        // The realtime model knows only its instructions, so they carry where it runs (DMN-117), the thread's
        // conversation (DMN-105) and the conversations of ended sessions not in it yet (DMN-113).
        let spoken = lock(&actor.voice_logs).clone();
        let (instructions, identity) = actor.log.with_state(|state| {
            (
                crate::live_context::live_instructions(&title, &about, state, &spoken),
                crate::live_context::live_identity(&about, state),
            )
        });
        self.push(&actor, ThreadEvent::LiveSession { owner: Some(owner) });
        self.watch_silence(&actor, slot);
        let call = call(instructions);
        let answer = blocking(move || process.call(call)).await?;
        actor.touch();
        let answer = answer.map_err(|error| {
            match &error {
                // omp refused before a session existed: no `live_end` will close it.
                omp_rpc::Error::Command { error, .. }
                    if LIVE_NOT_STARTED.iter().any(|known| error.contains(known)) =>
                {
                    if actor.release_voice(slot) {
                        self.push(&actor, ThreadEvent::LiveSession { owner: None });
                    }
                }
                // The session started and failed: omp's `live_end` frees the slot.
                omp_rpc::Error::Command { .. } => {}
                // The process is gone, and the session with it.
                _ => {
                    actor.release_voice(slot);
                }
            }
            live_failure(error)
        })?;
        Ok((answer, identity))
    }

    /// Stops the thread's live voice session (DMN-102); a thread whose omp does not run has none, and omp succeeds
    /// without one.
    pub async fn live_stop(&self, id: &str) -> Result<()> {
        let actor = self.actor(id).await?;
        let Some(process) = actor.process() else {
            return Ok(());
        };
        match blocking(move || process.call(OmpCall::LiveStop)).await? {
            Ok(_) | Err(omp_rpc::Error::Closed) => Ok(()),
            Err(error) => Err(live_failure(error)),
        }
    }

    /// Mutes or unmutes the thread's live voice session (DMN-102); returns the mute omp applied.
    pub async fn live_mute(&self, id: &str, muted: bool) -> Result<bool> {
        let actor = self.actor(id).await?;
        let process = actor
            .process()
            .filter(|_| lock(&actor.voice).is_some())
            .ok_or(SupervisorError::NoLiveSession)?;
        let call = OmpCall::LiveMute(LiveMuteCommand { muted: Some(muted) });
        match blocking(move || process.call(call)).await? {
            Ok(value) => value.get("muted").and_then(Value::as_bool).ok_or_else(|| {
                SupervisorError::Internal(format!("unexpected live_mute answer: {value}"))
            }),
            Err(omp_rpc::Error::Command { error, .. }) if error.contains(LIVE_NO_SESSION) => {
                Err(SupervisorError::NoLiveSession)
            }
            Err(error) => Err(live_failure(error)),
        }
    }

    /// Stops every live voice session started by `connection`, which closed (DMN-103).
    pub async fn release_live(&self, connection: u64) {
        let owned: Vec<String> = lock(&self.inner.actors)
            .values()
            .filter(|actor| {
                lock(&actor.voice)
                    .as_ref()
                    .is_some_and(|slot| slot.owner.connection == connection)
            })
            .map(|actor| actor.id.clone())
            .collect();
        for id in owned {
            if let Err(error) = self.live_stop(&id).await {
                warn!(thread = %id, %error, "cannot stop the live session of a closed connection");
            }
        }
    }

    /// Hands the spoken conversations of ended live sessions to omfp's omp extension once the session settled
    /// (DMN-113): its `/omfp-voice-log` appends each as one `custom` message without a turn. Housekeeping, like the
    /// root sync: no activity of the thread. A conversation leaves the queue once omp took it, or refused it; one the
    /// process could not take (it went away) waits for the next one. Without the extension's command nothing is sent:
    /// omp would hand the text to the model.
    pub(super) async fn record_voice(&self, id: &str) {
        let Some(actor) = self.lookup(id) else {
            return;
        };
        let Some(process) = actor.process() else {
            return;
        };
        let _one_at_a_time = actor.local_commands.lock().await;
        if !actor.status().settled {
            return;
        }
        let announced = actor.log.with_state(|state| {
            state
                .commands
                .iter()
                .any(|command| command.name == crate::voice_log::COMMAND)
        });
        if !announced {
            warn!(thread = %id, "omp did not load omfp's extension: the live voice conversation stays out of the thread");
            return;
        }
        loop {
            let Some(spoken) = lock(&actor.voice_logs).first().cloned() else {
                return;
            };
            let message = spoken.command();
            let sending = Arc::clone(&process);
            let sent = blocking(move || {
                sending.prompt(PromptCommand {
                    message,
                    images: None,
                    streaming_behavior: None,
                })
            })
            .await;
            match sent {
                Ok(Ok(_)) => {}
                // omp refused it: sending it again would not change that.
                Ok(Err(error @ omp_rpc::Error::Command { .. })) => {
                    warn!(thread = %id, %error, "omp refused the live voice conversation");
                }
                Ok(Err(error)) => {
                    warn!(thread = %id, %error, "cannot record the live voice conversation now");
                    return;
                }
                Err(error) => {
                    warn!(thread = %id, %error, "cannot record the live voice conversation now");
                    return;
                }
            }
            let mut logs = lock(&actor.voice_logs);
            if logs.first() == Some(&spoken) {
                logs.remove(0);
            }
        }
    }

    /// Ends the thread's live session `slot` once nobody spoke and no delegated work ran for [`LIVE_SILENCE`]
    /// (DMN-114): a forgotten session holds a realtime call and the thread's omp (DMN-103). The watch ends with the
    /// session; it holds neither the supervisor nor the thread.
    fn watch_silence(&self, actor: &Arc<Actor>, slot: u64) {
        let inner = Arc::downgrade(&self.inner);
        let thread = Arc::downgrade(actor);
        tokio::spawn(async move {
            loop {
                let Some(actor) = thread.upgrade() else {
                    return;
                };
                let Some(heard) = lock(&actor.voice)
                    .as_ref()
                    .filter(|voice| voice.id == slot)
                    .map(|voice| voice.heard)
                else {
                    return;
                };
                let deadline = heard + LIVE_SILENCE;
                if Instant::now() < deadline {
                    drop(actor);
                    tokio::time::sleep_until(deadline).await;
                    continue;
                }
                // Delegated work can take longer than the silence: the voice is waiting for it.
                let working = actor.log.with_state(|state| {
                    state.live.as_ref().and_then(|live| live.phase) == Some(LivePhase::Working)
                });
                if working {
                    actor.heard();
                    continue;
                }
                let Some(inner) = inner.upgrade() else {
                    return;
                };
                info!(thread = %actor.id, "ending a silent live session");
                if let Err(error) = (Supervisor { inner }).live_stop(&actor.id).await {
                    warn!(thread = %actor.id, %error, "cannot end a silent live session");
                }
                return;
            }
        });
    }
}

/// A failed live command, readable (DMN-104); other errors keep their meaning (a process gone stays one).
fn live_failure(error: omp_rpc::Error) -> SupervisorError {
    match error {
        omp_rpc::Error::Command { error, .. } => SupervisorError::Live {
            message: live_error_message(&error),
            omp: error,
        },
        other => other.into(),
    }
}
