//! Agent supervision (02-daemon, "Agent supervision"): one actor per thread owns the thread's event log and, while
//! omp runs, its process. Lifecycle operations (start, stop, restart, root sync) are serialized per thread; omp
//! commands are forwarded concurrently (DMN-037); threads proceed in parallel.
//!
//! omp sits behind the [`AgentLauncher`] port (ARC-012). Time is tokio's clock, so component tests drive the idle
//! reaper with paused time.

use std::collections::HashMap;
use std::ffi::OsString;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use omfp_core::{
    LiveOwner, NotifyRequest, OpenFileRequest, ProcessState, SessionInfo, ThreadEvent, ThreadState,
};
use omfp_protocol::{NotifySent, RestartReason, TitleSource, Urgency};
use omp_rpc::{
    ExtensionUiRequest, FollowUpCommand, GetMessagesResult, LiveLevelsEvent, PromptCommand,
    RpcAgentEvent, RpcNotification, SetModelCommand, SteerCommand,
};
use serde_json::Value;
use tokio::sync::{broadcast, watch};
use tokio::task::JoinHandle;
use tokio::time::Instant;
use tracing::{info, warn};

use crate::agent::{AgentLauncher, AgentProcess, OmpCall, PromptAdmission};
use crate::conventions;
use crate::event_log::EventLog;
use crate::host_tools;
use crate::lock;
use crate::paths::DataDir;
use crate::store::{Thread, new_id};
use crate::threads::{ThreadError, Threads};
use crate::workspaces::{WorkspaceError, Workspaces};

mod cards;
mod dialogs;
mod fork;
mod import;
mod interrupted;
mod live;
mod login;
mod mcp;
mod models;
mod naming;
mod oauth;
mod predict;
mod process;
mod restart;
mod roots;
mod stopped;

pub use cards::CardWait;
pub use interrupted::{CRASH_RESUME_NOTICE, RESUME_NOTICE};
pub use login::{AuthOmp, LOGIN_MODEL};
pub use oauth::OAuthOwner;
pub use restart::Restart;

use process::{STDERR_TAIL_LINES, stderr_tail};

/// The event log of one thread: omp frames and daemon events folded by the shared reducer (ARC-006).
pub type ThreadLog = EventLog<ThreadEvent, ThreadState>;

/// How long shutdown waits for omp processes to stop (DMN-005).
pub const SHUTDOWN_GRACE: Duration = Duration::from_secs(10);

/// How long the `command_output` of a local command the daemon sent itself (`/mcp test`, a root sync's `/add-dir`)
/// may trail omp's answer to the prompt: omp writes the output first, so it is only in transit through the event pump
/// (DMN-029, DMN-191).
const OUTPUT_WAIT: Duration = Duration::from_secs(10);

/// A message for omp's queues while the agent works (`thread.steer`, `thread.follow_up`, DMN-226).
#[derive(Debug, Clone)]
pub enum QueuedMessage {
    /// Delivered after the current tool calls, before the next model call.
    Steer(SteerCommand),
    /// Delivered once the agent finished.
    FollowUp(FollowUpCommand),
}

/// An omp command that moves the session's leaf: the transcript is read again once it succeeded (DMN-111).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SessionChange {
    /// `fork`: a new session file too (DMN-072).
    Fork,
    /// `navigate_tree`: the same session file.
    Navigate,
}

/// Tools that never change workspace files, omp's and omfp's own; their end needs no rescan (DMN-023). Unknown tools
/// count as writers. omp has no `fetch` tool: `read` fetches URLs.
const READ_ONLY_TOOLS: &[&str] = &[
    "read",
    "grep",
    "glob",
    "find",
    "ast_grep",
    "web_search",
    "todo",
    "ask",
    "lsp",
    host_tools::NOTIFY,
    host_tools::SET_THREAD_TITLE,
    crate::agent_tools::THREAD_WAIT,
    crate::agent_tools::checks::WIDGET_CHECK,
    crate::agent_tools::checks::VIEWS_ERRORS,
    crate::agent_tools::windows::WINDOWS,
    crate::agent_tools::cards::CARD,
];

/// How many `live_levels` a slow subscriber may miss before it skips to the latest (DMN-110).
const LEVELS_BUFFER: usize = 8;

/// What `omfp_open_file` answers when no window shows its thread (DMN-060).
pub const NO_WINDOW: &str = "No omfp window shows this thread, so the file cannot be opened: give the user its path \
                             instead, or ask them to open the thread in omfp and try again.";

/// What `omfp_notify` answers when neither an omfp window nor a device got the notification (DMN-126, DMN-917).
pub const NOTIFY_NO_WINDOW: &str = "No omfp window is open and no device takes push notifications, so the user cannot \
                                    be notified: say it in your reply instead; they will read it when they open the \
                                    thread.";

/// Default `--max-processes`: concurrent omp processes (DMN-038).
pub const DEFAULT_MAX_PROCESSES: usize = 64;
/// Default `--idle-timeout-minutes` (DMN-034).
pub const DEFAULT_IDLE_MINUTES: u64 = 15;
/// Default `--event-buffer`: events kept per thread (DMN-041).
pub const DEFAULT_EVENT_BUFFER: usize = 2000;

/// Supervisor settings.
#[derive(Debug, Clone)]
pub struct SupervisorConfig {
    /// omp executable (DMN-006).
    pub omp_program: PathBuf,
    /// Environment overrides for every omp process (tests isolate omp with them).
    pub omp_env: Vec<(OsString, Option<OsString>)>,
    /// Overrides of the daemon's own environment that make up the user's own (standalone) omp, whose provider logins
    /// `auth.importable`/`auth.import` read (DMN-229, DMN-230); empty: the daemon's environment as inherited.
    pub user_omp_env: Vec<(OsString, Option<OsString>)>,
    /// Maximum concurrent omp processes (DMN-038).
    pub max_processes: usize,
    /// Idle, settled, unwatched processes are stopped after this long (DMN-034).
    pub idle_timeout: Duration,
    /// Events kept per thread for catch-up (DMN-041).
    pub event_capacity: usize,
    /// How far a subscriber may fall behind before it must resynchronize (PRT-023).
    pub live_buffer: usize,
    /// omfp's isolated omp agent directory, where the user's `APPEND_SYSTEM.md` and omp's credential store `agent.db`
    /// live (ARC-021, DMN-030, DMN-352).
    pub agent_dir: Option<PathBuf>,
    /// Generate and refresh automatic titles from meaningful new conversation (DMN-073). Tests against the
    /// fake LLM turn it off unless they script the extra model calls.
    pub title_generation: bool,
    /// `<static-dir>/builtin-widgets/` when the daemon serves a bundle with built-in widgets: the `omfp://` host URIs
    /// serve their sources (DMN-062).
    pub builtin_widgets: Option<PathBuf>,
}

impl SupervisorConfig {
    /// The defaults of `omfp daemon`'s options.
    #[must_use]
    pub fn new(omp_program: impl Into<PathBuf>) -> Self {
        Self {
            omp_program: omp_program.into(),
            omp_env: Vec::new(),
            user_omp_env: Vec::new(),
            max_processes: DEFAULT_MAX_PROCESSES,
            idle_timeout: Duration::from_mins(DEFAULT_IDLE_MINUTES),
            event_capacity: DEFAULT_EVENT_BUFFER,
            live_buffer: 4096,
            agent_dir: None,
            title_generation: true,
            builtin_widgets: None,
        }
    }
}

/// Why a supervisor operation failed.
#[derive(Debug, thiserror::Error)]
pub enum SupervisorError {
    #[error("at most {0} omp processes may run at once; stop another thread first")]
    LimitReached(usize),
    #[error(
        "omp session {session_id} is open in another omp process (e.g. in a terminal); close it there first"
    )]
    SessionLeased { session_id: String },
    /// omp could not start; `stderr_tail` holds the last lines of its stderr log (DMN-212).
    #[error("omp failed to start: {message}")]
    Start {
        message: String,
        stderr_tail: String,
    },
    #[error("omp `{command}` failed: {message}")]
    Omp {
        command: String,
        message: String,
        /// omp's own code (DMN-071).
        code: Option<String>,
    },
    #[error("the omp process is gone: {0}")]
    ProcessGone(String),
    #[error("interaction {0} is not pending (already answered or cancelled)")]
    AlreadyResolved(String),
    #[error(
        "tool call {0} does not wait for an answer (answered, timed out, cancelled, never waiting or unknown)"
    )]
    CardNotWaiting(String),
    #[error("{0}")]
    InvalidResponse(String),
    #[error("thread.live_connect needs a non-empty sdpOffer")]
    EmptyOffer,
    #[error("a live session is already running on this thread (started by {client})")]
    LiveActive { client: String },
    #[error("no live session is running on this thread")]
    NoLiveSession,
    #[error(
        "the thread is working: a restart would abort it; wait until it is idle (or stop it), then reconnect"
    )]
    Busy,
    #[error(
        "the thread is working: moving it to another workspace restarts its omp; wait until it is idle (or stop it), then move it"
    )]
    BusyMove,
    /// A live voice failure, readable (DMN-104); `omp` is omp's own message.
    #[error("{message}")]
    Live { message: String, omp: String },
    #[error("the daemon is shutting down")]
    ShuttingDown,
    #[error(
        "MCP servers belong to the workspace: omfp never writes omp's user MCP config; add the server to the \
         workspace's .omp/mcp.json instead (`/mcp add <name>` without `--scope user`, `/mcp enable|disable` of a \
         server defined there)"
    )]
    UserMcpConfig,
    #[error(transparent)]
    Thread(#[from] ThreadError),
    #[error(transparent)]
    Workspace(#[from] WorkspaceError),
    #[error("internal error: {0}")]
    Internal(String),
    /// `auth.import` while a login runs (DMN-230): omp's import would replace the accounts that login stores.
    #[error("a login is running; copy omp's logins after it ends")]
    LoginRunning,
    /// Standalone omp's login store cannot be copied (DMN-229, DMN-230): the reason, never its content.
    #[error("{0}")]
    StandaloneStore(String),
    /// `thread.resume` on a thread whose last turn no daemon stop interrupted, or that was resumed or got a message
    /// since (DMN-372).
    #[error(
        "the thread has no turn interrupted by a daemon restart (never interrupted, resumed already, or a message was \
         sent since)"
    )]
    NotInterrupted,
}

pub type Result<T, E = SupervisorError> = std::result::Result<T, E>;

impl SupervisorError {
    /// Whether the thread's omp process could not be started, so it never ran for this request (DMN-211).
    #[must_use]
    pub fn is_start_failure(&self) -> bool {
        matches!(
            self,
            Self::LimitReached(_) | Self::SessionLeased { .. } | Self::Start { .. }
        )
    }
}

impl From<omp_rpc::Error> for SupervisorError {
    fn from(error: omp_rpc::Error) -> Self {
        match error {
            omp_rpc::Error::Command {
                command,
                error,
                code,
            } => Self::Omp {
                command,
                message: error,
                code,
            },
            omp_rpc::Error::Timeout { command } => Self::Omp {
                command,
                message: "no response in time".into(),
                code: None,
            },
            other @ (omp_rpc::Error::Closed
            | omp_rpc::Error::Io(_)
            | omp_rpc::Error::Protocol(_)) => Self::ProcessGone(other.to_string()),
            other => Self::Omp {
                command: String::new(),
                message: other.to_string(),
                code: None,
            },
        }
    }
}

/// What the thread list shows about a thread's process (`ThreadSummary`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ThreadStatus {
    pub process: ProcessState,
    pub settled: bool,
    pub needs_attention: bool,
    /// Why the thread's omp should restart while background work holds the restart back (DMN-204, DMN-228).
    pub restart_pending: Vec<RestartReason>,
}

impl Default for ThreadStatus {
    fn default() -> Self {
        Self {
            process: ProcessState::Stopped,
            settled: true,
            needs_attention: false,
            restart_pending: Vec::new(),
        }
    }
}

#[allow(clippy::trivially_copy_pass_by_ref)] // `EventLog` takes `fn(&mut S, &E)`.
fn reduce(state: &mut ThreadState, event: &ThreadEvent) {
    state.apply(event);
}

async fn blocking<T: Send + 'static>(work: impl FnOnce() -> T + Send + 'static) -> Result<T> {
    tokio::task::spawn_blocking(work)
        .await
        .map_err(|error| SupervisorError::Internal(error.to_string()))
}

/// A running process of a thread.
struct Live {
    process: Arc<dyn AgentProcess>,
    generation: u64,
    /// Becomes `true` once every event of the process has been pushed.
    ended: watch::Receiver<bool>,
}

/// The live voice session of a thread, from `thread.live_connect` or `thread.live_start` until it ends (DMN-101).
struct VoiceSlot {
    /// Tells a session from the next one on the same thread.
    id: u64,
    owner: LiveOwner,
    /// When someone last spoke in it, or its delegated work last ran (DMN-114).
    heard: Instant,
}

/// A thread's prompts as `omfp_thread_wait` follows them (DMN-152).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct LastPrompt {
    /// The id of the last prompt omp admitted with agent work, until the thread's next process starts.
    pub id: Option<String>,
    /// Prompts on their way to omp, not admitted yet: each may become the last one.
    pub sending: usize,
}

/// A prompt on its way to omp, counted in [`LastPrompt::sending`] until it is admitted, fails or is dropped (DMN-152).
struct Sending<'a>(&'a watch::Sender<LastPrompt>);

impl<'a> Sending<'a> {
    fn new(last: &'a watch::Sender<LastPrompt>) -> Self {
        last.send_modify(|last| last.sending += 1);
        Self(last)
    }

    /// omp admitted the prompt with agent work: it is the last prompt before it stops counting as on its way.
    fn admitted(self, id: String) {
        self.0.send_modify(|last| last.id = Some(id));
    }
}

impl Drop for Sending<'_> {
    fn drop(&mut self) {
        self.0.send_modify(|last| last.sending -= 1);
    }
}

/// One thread: its log, its process and who watches it.
struct Actor {
    id: String,
    log: Arc<ThreadLog>,
    /// Serializes lifecycle operations (DMN-037).
    lifecycle: tokio::sync::Mutex<()>,
    live: Mutex<Option<Live>>,
    /// Makes check-forward-record of an answer atomic (DMN-051).
    answers: Mutex<()>,
    /// Subscriptions to the thread (PRT-025), one entry per subscription, the one the user last used on it last
    /// (DMN-060); only the watching ones count as watchers (PRT-222).
    watchers: Mutex<Vec<Watcher>>,
    /// Tells the entries of `watchers` apart.
    watcher_keys: AtomicU64,
    last_activity: Mutex<Instant>,
    /// A root sync was asked while the agent was busy (omp refuses `/add-dir` while streaming); it runs once the
    /// session settles (DMN-029).
    roots_pending: AtomicBool,
    /// Conversation-driven title cadence and pending topic confirmation (DMN-073).
    title_policy: tokio::sync::Mutex<crate::titles::RollingTitle>,
    /// Serializes session renames; each sender reads the latest stored title after taking it.
    title_sync: tokio::sync::Mutex<()>,
    /// The running title generation, aborted when the thread is forgotten.
    title_task: Mutex<Option<JoinHandle<()>>>,
    /// The live voice session (DMN-101).
    voice: Mutex<Option<VoiceSlot>>,
    /// The conversations of ended live sessions not in the thread yet: they wait for the session to settle, and the
    /// next session's context reads them meanwhile (DMN-113).
    voice_logs: Mutex<Vec<crate::voice_log::Spoken>>,
    /// omp's `live_levels`, which bypass the log (DMN-110).
    levels: broadcast::Sender<LiveLevelsEvent>,
    /// The last prompt omp admitted with agent work and the prompts on their way to omp (DMN-152).
    last_prompt: watch::Sender<LastPrompt>,
    /// Serializes the daemon's own local commands (`/mcp test`, root sync), whose `command_output` frames carry no id
    /// (DMN-029, DMN-191).
    local_commands: tokio::sync::Mutex<()>,
    /// The daemon's `/mcp test` in flight: its `command_output` goes here, not into the transcript (DMN-200).
    mcp_check: Mutex<Option<mcp::PendingCheck>>,
    /// The daemon's root sync command (`/add-dir`, `/remove-dir`) in flight: its `command_output` goes here, not into
    /// the transcript (DMN-029).
    root_sync: Mutex<Option<roots::PendingRoot>>,
    /// The workspace folder the running omp read its MCP configs from and their fingerprint then (DMN-201).
    mcp_configs: Mutex<Option<(PathBuf, crate::omp_mcp::ConfigFingerprint)>>,
    /// The restart the daemon owes the thread's omp, and why (DMN-203, DMN-204, DMN-228).
    restart: Mutex<restart::DueRestart>,
    /// Held (shared) while a message is on its way to omp (DMN-226), so a restart never cuts it, nor the answer of
    /// the prompt that asked for it (`/mcp add`, DMN-203, DMN-227).
    prompting: tokio::sync::RwLock<()>,
    /// The source session file a forked thread's first start copies (`--fork`, DMN-301), taken by that start.
    fork_source: Mutex<Option<PathBuf>>,
    /// The model the stored session restores, read from its file when omp could not start (DMN-338); cleared when omp
    /// starts.
    session_model: Mutex<Option<String>>,
    /// The OAuth sign-ins the running omp started that wait for their loopback callback (DMN-340); cleared when omp
    /// starts or stops.
    oauth: Mutex<crate::oauth_relay::Flows>,
    /// The `omfp_card` calls waiting for an answer, by tool call id (DMN-911, AGT-097).
    cards: Mutex<HashMap<String, tokio::sync::oneshot::Sender<omfp_protocol::CardAnswer>>>,
    /// A message went to omp as agent work and the turn it starts has not settled yet: the shutdown, or omp exiting on
    /// its own, counts the thread as mid-turn even before omp reports the turn (DMN-370, DMN-377). Cleared when the
    /// session settles, a prompt turns out to be a local command, a send fails, the process stops or exits, or a new
    /// process starts.
    turn_requested: AtomicBool,
    /// A stop the user or the daemon chose took the process and the thread does not show `Stopped` yet: its unsettled
    /// state is no interruption (DMN-374). Cleared once it shows `Stopped`, or when a new process starts.
    stopping: AtomicBool,
}

impl Actor {
    fn new(id: &str, config: &SupervisorConfig) -> Self {
        Self {
            id: id.to_owned(),
            log: Arc::new(EventLog::new(
                new_id(),
                ThreadState::default(),
                reduce,
                config.event_capacity,
                config.live_buffer,
            )),
            lifecycle: tokio::sync::Mutex::new(()),
            live: Mutex::new(None),
            answers: Mutex::new(()),
            watchers: Mutex::new(Vec::new()),
            watcher_keys: AtomicU64::new(0),
            last_activity: Mutex::new(Instant::now()),
            roots_pending: AtomicBool::new(false),
            title_policy: tokio::sync::Mutex::new(crate::titles::RollingTitle::default()),
            title_sync: tokio::sync::Mutex::new(()),
            title_task: Mutex::new(None),
            voice: Mutex::new(None),
            voice_logs: Mutex::new(Vec::new()),
            levels: broadcast::channel(LEVELS_BUFFER).0,
            last_prompt: watch::Sender::new(LastPrompt::default()),
            local_commands: tokio::sync::Mutex::new(()),
            mcp_check: Mutex::new(None),
            root_sync: Mutex::new(None),
            mcp_configs: Mutex::new(None),
            restart: Mutex::new(restart::DueRestart::default()),
            prompting: tokio::sync::RwLock::new(()),
            fork_source: Mutex::new(None),
            session_model: Mutex::new(None),
            oauth: Mutex::new(crate::oauth_relay::Flows::default()),
            cards: Mutex::new(HashMap::new()),
            turn_requested: AtomicBool::new(false),
            stopping: AtomicBool::new(false),
        }
    }

    fn process(&self) -> Option<Arc<dyn AgentProcess>> {
        lock(&self.live)
            .as_ref()
            .map(|live| Arc::clone(&live.process))
    }

    fn status(&self) -> ThreadStatus {
        let restart_pending = lock(&self.restart).pending();
        let waiting_card = !lock(&self.cards).is_empty();
        self.log.with_state(|state| ThreadStatus {
            process: state.process.clone(),
            settled: state.settled,
            needs_attention: !state.interactions.is_empty() || waiting_card,
            restart_pending,
        })
    }

    fn touch(&self) {
        *lock(&self.last_activity) = Instant::now();
    }

    /// Someone spoke in the thread's live session, or it waits for its delegated work (DMN-114).
    fn heard(&self) {
        if let Some(voice) = lock(&self.voice).as_mut() {
            voice.heard = Instant::now();
        }
    }

    /// Running, settled, without pending requests and unwatched since at least `timeout` (DMN-034): subscriptions
    /// kept only for a quick return do not count (PRT-222, DMN-356).
    fn is_idle(&self, timeout: Duration, now: Instant) -> bool {
        lock(&self.live).is_some()
            && !lock(&self.watchers).iter().any(|watcher| watcher.watching)
            && self.log.with_state(|state| {
                state.process == ProcessState::Running
                    && state.settled
                    && state.interactions.is_empty()
            })
            && now.saturating_duration_since(*lock(&self.last_activity)) >= timeout
            && lock(&self.voice).is_none()
    }

    /// No omp, the status of a thread never loaded, nothing a session file cannot give back, and unused since at least
    /// `timeout` (DMN-365): the daemon may forget the actor once nothing else holds it.
    fn is_dormant(&self, timeout: Duration, now: Instant) -> bool {
        lock(&self.live).is_none()
            && self.status() == ThreadStatus::default()
            && lock(&self.voice).is_none()
            && lock(&self.voice_logs).is_empty()
            && lock(&self.fork_source).is_none()
            && lock(&self.session_model).is_none()
            && lock(&self.title_task)
                .as_ref()
                .is_none_or(JoinHandle::is_finished)
            && now.saturating_duration_since(*lock(&self.last_activity)) >= timeout
    }

    /// Frees the live session slot if it still holds session `id`; `true` when it did.
    fn release_voice(&self, id: u64) -> bool {
        lock(&self.voice).take_if(|slot| slot.id == id).is_some()
    }
}

struct Inner {
    launcher: Arc<dyn AgentLauncher>,
    threads: Arc<Threads>,
    workspaces: Arc<Workspaces>,
    data: DataDir,
    config: SupervisorConfig,
    actors: Mutex<HashMap<String, Arc<Actor>>>,
    /// Processes running or starting (DMN-038).
    running: AtomicUsize,
    generations: AtomicU64,
    /// Numbers live sessions (DMN-101).
    voice_ids: AtomicU64,
    /// Ids of threads whose [`ThreadStatus`] changed.
    changes: broadcast::Sender<String>,
    /// Ids of threads that finished a tool execution (a rescan trigger, DMN-023).
    tool_ends: broadcast::Sender<String>,
    /// Clients watching each workspace (subscribers of `views/<id>` or `jobs/<id>`), which polls it (DMN-023).
    workspace_watchers: Mutex<HashMap<String, usize>>,
    /// Backs the `omfp://` URIs of the workspace of every thread launched from now on (DMN-108, DMN-199, AGT-081);
    /// set by the server once its services exist, dropped at shutdown (the services hold the supervisor too).
    widget_host: Mutex<Option<Arc<dyn host_tools::WidgetHost>>>,
    /// Backs the agent tools of every thread launched from now on (AGT-040, DMN-151); set and dropped like
    /// `widget_host`.
    agent_host: Mutex<Option<Arc<dyn host_tools::AgentHost>>>,
    /// Notifies the user in their most recently focused window, the last step of `omfp_notify` (DMN-375), and on
    /// their devices (DMN-917); set by the server once its windows exist.
    notify_host: Mutex<Option<Arc<dyn host_tools::NotifyHost>>>,
    shutting_down: AtomicBool,
    /// Held (shared) while a message's admission clears a thread's interrupted mark, and exclusively while the shutdown
    /// marks the unsettled threads, so a clear never deletes a mark the shutdown just wrote (DMN-370, DMN-373).
    interrupted_marks: tokio::sync::RwLock<()>,
    /// The running `auth.login` and the numbers telling logins apart (DMN-222).
    login: Mutex<Option<login::Running>>,
    logins: AtomicU64,
    /// Serializes the writes to omfp's credential store the daemon starts (DMN-230): `auth.import` holds it for its
    /// whole run, `auth.logout` too, and a login takes it to begin, so it waits for a running import.
    credential_writes: tokio::sync::Mutex<()>,
    /// What the daemon knows of the models omp can use (DMN-235..DMN-237).
    models: models::UsableModels,
    /// The omp answering `prompts.predict_word` (DMN-360..DMN-363).
    predictor: predict::Predictor,
}

/// The agent supervisor. Cheap to clone.
#[derive(Clone)]
pub struct Supervisor {
    inner: Arc<Inner>,
}

impl std::fmt::Debug for Supervisor {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Supervisor")
            .field("config", &self.inner.config)
            .finish_non_exhaustive()
    }
}

/// One subscription to a thread (PRT-025): its connection and whether it watches the thread or only keeps it for a
/// quick return (PRT-222).
#[derive(Debug, Clone, Copy)]
struct Watcher {
    key: u64,
    connection: u64,
    watching: bool,
}

/// Counts a client subscribed to a thread while alive (PRT-025), watching it or not (PRT-222).
pub struct WatchGuard {
    actor: Arc<Actor>,
    key: u64,
}

impl std::fmt::Debug for WatchGuard {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_tuple("WatchGuard").field(&self.actor.id).finish()
    }
}

impl WatchGuard {
    /// Whether the subscription watches the thread (PRT-223). Watching again makes its window the one that subscribed
    /// most recently (DMN-060); a subscription that stops watching starts the idle timeout as an unsubscribe does
    /// (DMN-034).
    pub fn set_watching(&self, watching: bool) {
        let mut watchers = lock(&self.actor.watchers);
        let Some(index) = watchers.iter().position(|watcher| watcher.key == self.key) else {
            return;
        };
        let mut watcher = watchers.remove(index);
        watcher.watching = watching;
        watchers.push(watcher);
        drop(watchers);
        if !watching {
            self.actor.touch();
        }
    }
}

impl Drop for WatchGuard {
    fn drop(&mut self) {
        lock(&self.actor.watchers).retain(|watcher| watcher.key != self.key);
        // The idle timeout counts from the moment the last client left.
        self.actor.touch();
    }
}

/// Counts a client watching a workspace while alive (DMN-023).
pub struct WorkspaceWatchGuard {
    inner: Arc<Inner>,
    id: String,
}

impl std::fmt::Debug for WorkspaceWatchGuard {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_tuple("WorkspaceWatchGuard")
            .field(&self.id)
            .finish()
    }
}

impl Drop for WorkspaceWatchGuard {
    fn drop(&mut self) {
        let mut watchers = lock(&self.inner.workspace_watchers);
        if let Some(count) = watchers.get_mut(&self.id) {
            *count -= 1;
            if *count == 0 {
                watchers.remove(&self.id);
            }
        }
    }
}

impl Supervisor {
    #[must_use]
    pub fn new(
        launcher: Arc<dyn AgentLauncher>,
        threads: Arc<Threads>,
        workspaces: Arc<Workspaces>,
        data: DataDir,
        config: SupervisorConfig,
    ) -> Self {
        Self {
            inner: Arc::new(Inner {
                launcher,
                threads,
                workspaces,
                data,
                config,
                actors: Mutex::new(HashMap::new()),
                running: AtomicUsize::new(0),
                generations: AtomicU64::new(0),
                voice_ids: AtomicU64::new(0),
                changes: broadcast::channel(256).0,
                tool_ends: broadcast::channel(256).0,
                workspace_watchers: Mutex::new(HashMap::new()),
                widget_host: Mutex::new(None),
                agent_host: Mutex::new(None),
                notify_host: Mutex::new(None),
                shutting_down: AtomicBool::new(false),
                interrupted_marks: tokio::sync::RwLock::new(()),
                login: Mutex::new(None),
                models: models::UsableModels::default(),
                logins: AtomicU64::new(0),
                credential_writes: tokio::sync::Mutex::new(()),
                predictor: predict::Predictor::default(),
            }),
        }
    }

    /// Gives the threads launched from now on the `omfp://` URIs of their workspace (DMN-108, DMN-199, AGT-081).
    pub fn set_widget_host(&self, host: Arc<dyn host_tools::WidgetHost>) {
        *lock(&self.inner.widget_host) = Some(host);
    }

    /// Gives the threads launched from now on the agent tools of the registry (AGT-040, DMN-151).
    pub fn set_agent_host(&self, host: Arc<dyn host_tools::AgentHost>) {
        *lock(&self.inner.agent_host) = Some(host);
    }

    /// Gives `omfp_notify` the user's most recently focused window as its last resort (DMN-375) and their devices
    /// (DMN-917).
    pub fn set_notify_host(&self, host: Arc<dyn host_tools::NotifyHost>) {
        *lock(&self.inner.notify_host) = Some(host);
    }

    /// Ids of threads whose agent finished a tool execution (`tool_execution_end`).
    #[must_use]
    pub fn subscribe_tool_ends(&self) -> broadcast::Receiver<String> {
        self.inner.tool_ends.subscribe()
    }

    /// Ids of threads whose process state, settledness or pending requests changed.
    #[must_use]
    pub fn subscribe_changes(&self) -> broadcast::Receiver<String> {
        self.inner.changes.subscribe()
    }

    /// The event log of a thread (PRT-020..022).
    pub async fn thread_log(&self, id: &str) -> Result<Arc<ThreadLog>> {
        Ok(Arc::clone(&self.actor(id).await?.log))
    }

    /// Marks the thread as subscribed by connection `connection` until the guard drops (PRT-025). A `watching`
    /// subscription watches it and makes its window the one the user last used on the thread (DMN-060); one that
    /// only keeps the thread for a quick return does neither (PRT-222, DMN-356, DMN-357).
    pub async fn watch(&self, id: &str, connection: u64, watching: bool) -> Result<WatchGuard> {
        let actor = self.actor(id).await?;
        let key = actor.watcher_keys.fetch_add(1, Ordering::Relaxed);
        lock(&actor.watchers).push(Watcher {
            key,
            connection,
            watching,
        });
        Ok(WatchGuard { actor, key })
    }

    /// Connection `connection` sent thread `id` something on the user's behalf: if it watches the thread, it becomes
    /// the window the user last used on it (DMN-060); a subscription that only keeps the thread does not count
    /// (DMN-357).
    pub fn used(&self, id: &str, connection: u64) {
        if let Some(actor) = self.lookup(id) {
            let mut watchers = lock(&actor.watchers);
            if let Some(index) = watchers
                .iter()
                .rposition(|watcher| watcher.watching && watcher.connection == connection)
            {
                let watcher = watchers.remove(index);
                watchers.push(watcher);
            }
        }
    }

    /// Number of subscriptions watching the thread (PRT-025); the ones that only keep it do not count (PRT-222).
    #[must_use]
    pub fn watchers(&self, id: &str) -> usize {
        self.lookup(id).map_or(0, |actor| {
            lock(&actor.watchers)
                .iter()
                .filter(|watcher| watcher.watching)
                .count()
        })
    }

    /// Asks the window the user last used on thread `id` to open `path` at `line` (DMN-060): an `open_file` event
    /// naming its connection, which the window acts on. Without a window watching the thread the error tells the
    /// agent what to do instead.
    pub fn open_file(&self, id: &str, path: &str, line: Option<u64>) -> Result<(), String> {
        self.ask_last_window(id, NO_WINDOW, |connection| {
            ThreadEvent::OpenFile(OpenFileRequest {
                id: new_id(),
                connection,
                path: path.to_owned(),
                line,
            })
        })
    }

    /// Notifies the user about thread `id` (DMN-125, DMN-375): a `notify` event naming the connection of the window
    /// the user last used on the thread, which the window shows as a notice about the thread (UI-215); else one
    /// naming the window that last subscribed the thread and now only keeps it (DMN-357); else a `notify` window
    /// request to the user's most recently focused window, whatever it shows (UI-936). Then a push to the user's
    /// devices while no window has the focus, or with `urgency` high (DMN-917). The error, when neither a window nor
    /// a device got it, tells the agent what to do instead (DMN-126); a window too busy to take it is the error only
    /// when no device got it either.
    pub fn notify(
        &self,
        id: &str,
        title: &str,
        body: &str,
        urgency: Urgency,
    ) -> Result<NotifySent, String> {
        let host = lock(&self.inner.notify_host).clone();
        let window = self.notify_window(id, title, body, host.as_deref());
        let devices = host.map_or(0, |host| host.push(id, title, body, urgency));
        match window {
            Ok(true) => Ok(NotifySent {
                window: true,
                devices,
            }),
            _ if devices > 0 => Ok(NotifySent {
                window: false,
                devices,
            }),
            Ok(false) => Err(NOTIFY_NO_WINDOW.to_owned()),
            Err(error) => Err(error),
        }
    }

    /// The window part of [`Self::notify`]: `Ok(false)` when no window is connected at all.
    fn notify_window(
        &self,
        id: &str,
        title: &str,
        body: &str,
        host: Option<&dyn host_tools::NotifyHost>,
    ) -> Result<bool, String> {
        if let Some(actor) = self.lookup(id) {
            let connection = {
                let watchers = lock(&actor.watchers);
                watchers
                    .iter()
                    .rev()
                    .find(|watcher| watcher.watching)
                    .or_else(|| watchers.last())
                    .map(|watcher| watcher.connection)
            };
            if let Some(connection) = connection {
                self.push(
                    &actor,
                    ThreadEvent::Notify(NotifyRequest {
                        id: new_id(),
                        connection,
                        title: title.to_owned(),
                        body: body.to_owned(),
                    }),
                );
                return Ok(true);
            }
        }
        host.map_or(Ok(false), |host| host.focused_window(id, title, body))
    }

    /// Pushes the event `request` makes for the connection of the window the user last used on thread `id`
    /// (DMN-060); `absent` when no window watches the thread (a window that only keeps it does not, DMN-357).
    fn ask_last_window(
        &self,
        id: &str,
        absent: &str,
        request: impl FnOnce(u64) -> ThreadEvent,
    ) -> Result<(), String> {
        let actor = self.lookup(id).ok_or(absent)?;
        let connection = lock(&actor.watchers)
            .iter()
            .rev()
            .find(|watcher| watcher.watching)
            .map(|watcher| watcher.connection)
            .ok_or(absent)?;
        self.push(&actor, request(connection));
        Ok(())
    }

    /// Whether the thread has a live omp process.
    #[must_use]
    pub fn is_running(&self, id: &str) -> bool {
        self.lookup(id)
            .is_some_and(|actor| lock(&actor.live).is_some())
    }

    /// Marks the workspace as watched until the guard drops (DMN-023).
    #[must_use]
    pub fn watch_workspace(&self, id: &str) -> WorkspaceWatchGuard {
        *lock(&self.inner.workspace_watchers)
            .entry(id.to_owned())
            .or_default() += 1;
        WorkspaceWatchGuard {
            inner: Arc::clone(&self.inner),
            id: id.to_owned(),
        }
    }

    /// Number of clients watching the workspace (DMN-023).
    #[must_use]
    pub fn workspace_watchers(&self, id: &str) -> usize {
        lock(&self.inner.workspace_watchers)
            .get(id)
            .copied()
            .unwrap_or(0)
    }

    /// What the thread list shows about the thread.
    #[must_use]
    pub fn status(&self, id: &str) -> ThreadStatus {
        self.lookup(id)
            .map_or_else(ThreadStatus::default, |actor| actor.status())
    }

    /// The thread's last prompt and the prompts on their way to it, as they change (DMN-152).
    pub async fn last_prompt(&self, id: &str) -> Result<watch::Receiver<LastPrompt>> {
        Ok(self.actor(id).await?.last_prompt.subscribe())
    }

    /// The model the thread's stored session restores, known from its session file after omp could not start
    /// (DMN-338); `None` while omp runs or before a failed start.
    #[must_use]
    pub fn session_model(&self, id: &str) -> Option<String> {
        self.lookup(id)
            .and_then(|actor| lock(&actor.session_model).clone())
    }

    /// Starts omp for the thread if it is not running.
    pub async fn start(&self, id: &str) -> Result<()> {
        let actor = self.actor(id).await?;
        self.ensure_running(&actor).await.map(drop)
    }

    /// `thread.set_model` (DMN-339): a running omp switches with `set_model`, then the thread stores the choice. A
    /// thread whose omp does not run stores it first and starts omp with it (`--model`, DMN-030), resuming the same
    /// session: the change never needs the session's saved model, which may be one omp cannot restore. Nothing else
    /// ever changes the model.
    pub async fn set_model(&self, id: &str, command: SetModelCommand) -> Result<()> {
        let actor = self.actor(id).await?;
        let model = format!("{}/{}", command.provider, command.model_id);
        if actor.process().is_none() {
            let lifecycle = actor.lifecycle.lock().await;
            if actor.process().is_none() {
                self.store_model(id, model).await?;
                return self.start_locked(&actor).await.map(drop);
            }
            drop(lifecycle);
        }
        self.call(id, OmpCall::SetModel(command)).await?;
        self.store_model(id, model).await
    }

    async fn store_model(&self, id: &str, model: String) -> Result<()> {
        let id = id.to_owned();
        self.stores(move |inner| inner.threads.set_model(&id, Some(&model)))
            .await
            .map(drop)
    }

    /// Stops the thread's omp process, if any. Cancellation-safe ([`Self::detached`]).
    pub async fn stop(&self, id: &str) -> Result<()> {
        let id = id.to_owned();
        self.detached(|supervisor| async move { supervisor.stop_now(&id).await })
            .await
    }

    async fn stop_now(&self, id: &str) -> Result<()> {
        let actor = self.actor(id).await?;
        let _lifecycle = actor.lifecycle.lock().await;
        self.stop_locked(&actor).await
    }

    /// Stops the thread, then every thread of its spawned tree (AGT-071, DMN-162) in creation order, reading the tree
    /// again after each pass until a pass finds no member left, so threads spawned meanwhile stop too. Every member is
    /// tried; the first error comes back after that. Returns the stopped threads in the order they were stopped.
    /// Cancellation-safe ([`Self::detached`]): an agent stopping its own tree loses its call with its process.
    pub async fn stop_tree(&self, id: &str) -> Result<Vec<String>> {
        let id = id.to_owned();
        self.detached(|supervisor| async move { supervisor.stop_tree_now(&id).await })
            .await
    }

    async fn stop_tree_now(&self, id: &str) -> Result<Vec<String>> {
        self.stop_now(id).await?;
        let mut stopped = vec![id.to_owned()];
        let mut failed = None;
        loop {
            let root = id.to_owned();
            let tree = self
                .stores(move |inner| inner.threads.spawned(&root))
                .await?;
            let pending: Vec<String> = tree
                .into_iter()
                .filter(|member| !stopped.contains(member))
                .collect();
            if pending.is_empty() {
                break;
            }
            for member in pending {
                if let Err(error) = self.stop_now(&member).await {
                    warn!(thread = %member, %error, "cascade stop failed");
                    failed.get_or_insert(error);
                }
                stopped.push(member);
            }
        }
        failed.map_or(Ok(stopped), Err)
    }

    /// Runs a lifecycle operation as a task of its own that the caller only awaits, so dropping the caller cannot
    /// interrupt it half-way: an agent stopping or restarting its own thread through a host tool loses that call when
    /// its omp process dies, and an operation cut after taking the process would never report it stopped nor release
    /// its slot of the process limit (DMN-038).
    async fn detached<T, F>(&self, operation: impl FnOnce(Self) -> F) -> Result<T>
    where
        T: Send + 'static,
        F: Future<Output = Result<T>> + Send + 'static,
    {
        tokio::spawn(operation(self.clone()))
            .await
            .map_err(|error| SupervisorError::Internal(error.to_string()))?
    }

    /// Deletes the thread (DMN-039): its records first, so no omp can start for it any more (every start reads them
    /// under the thread's lifecycle lock), then its process, waiting for a start under way, then its directory. Once it
    /// returns no omp runs for the thread and nothing writes its directory again. Until then its workspace cannot be
    /// removed (DMN-028): a start under way still creates its folder. The hold names the workspace the records name
    /// when they go, which a move (DMN-283) may change meanwhile. Cancellation-safe ([`Self::detached`]).
    pub async fn delete(&self, id: &str) -> Result<()> {
        self.delete_where(id, None).await.map(|_| ())
    }

    /// [`Self::delete`] of a thread archived at or before `archived_by` (unix ms) only (DMN-395): `false`, nothing
    /// deleted, when it is not. Its records go in one statement with that check, so an unarchive meanwhile always
    /// keeps the thread whole.
    pub async fn delete_archived(&self, id: &str, archived_by: i64) -> Result<bool> {
        self.delete_where(id, Some(archived_by)).await
    }

    async fn delete_where(&self, id: &str, archived_by: Option<i64>) -> Result<bool> {
        let id = id.to_owned();
        self.detached(move |supervisor| async move {
            let _hold = loop {
                let thread = supervisor.thread(&id).await?;
                if archived_by.is_some_and(|by| thread.archived_at.is_none_or(|at| at > by)) {
                    return Ok(false);
                }
                let workspace_id = thread.workspace_id;
                let hold = supervisor.inner.workspaces.hold_removal(&workspace_id);
                let thread_id = id.clone();
                if supervisor
                    .stores(move |inner| {
                        inner
                            .threads
                            .delete_record(&thread_id, &workspace_id, archived_by)
                    })
                    .await?
                {
                    break hold;
                }
            };
            supervisor.forget(&id).await?;
            supervisor
                .stores(move |inner| inner.threads.remove_dir(&id))
                .await?;
            Ok(true)
        })
        .await
    }

    /// Stops the thread's process and forgets its actor (the thread's records are gone).
    async fn forget(&self, id: &str) -> Result<()> {
        let Some(actor) = self.lookup(id) else {
            return Ok(());
        };
        {
            let _lifecycle = actor.lifecycle.lock().await;
            self.stop_locked(&actor).await?;
        }
        if let Some(task) = lock(&actor.title_task).take() {
            task.abort();
        }
        lock(&self.inner.actors).remove(id);
        Ok(())
    }

    /// Sends a prompt, starting omp first when needed (DMN-070); returns at admission (PRT-030).
    /// Admitted agent work names or reconsiders the thread's automatic title (DMN-073) and clears the thread's
    /// interrupted mark (DMN-373). A `/mcp` command that would make omp write its user MCP config is refused
    /// (DMN-350). Cancellation-safe ([`Self::detached`]): a send under way reaches omp anyway, so its bookkeeping
    /// runs to the end even when the caller goes away.
    pub async fn prompt(&self, id: &str, command: PromptCommand) -> Result<PromptAdmission> {
        let id = id.to_owned();
        self.detached(|supervisor| async move { supervisor.prompt_now(&id, command).await })
            .await
    }

    async fn prompt_now(&self, id: &str, command: PromptCommand) -> Result<PromptAdmission> {
        let actor = self.actor(id).await?;
        self.refuse_user_mcp_config(id, &command.message).await?;
        let message = command.message.clone();
        let sending = Sending::new(&actor.last_prompt);
        let (admission, admitted_by) = self
            .deliver(&actor, move |process| process.prompt(command))
            .await?;
        if admission.agent_invoked {
            sending.admitted(admission.prompt_id.clone());
            self.clear_interrupted(&actor, &admitted_by).await;
            self.consider_title(&actor, message).await;
        } else {
            actor.turn_requested.store(false, Ordering::SeqCst);
        }
        Ok(admission)
    }

    /// Puts a message in omp's steering or follow-up queue with a prompt's bookkeeping (DMN-226):
    /// omp started when needed, root sync first, automatic-title consideration from admitted text (DMN-073), the
    /// interrupted mark cleared (DMN-373). Cancellation-safe, as [`Self::prompt`].
    pub async fn queue(&self, id: &str, message: QueuedMessage) -> Result<()> {
        let id = id.to_owned();
        self.detached(|supervisor| async move { supervisor.queue_now(&id, message).await })
            .await
    }

    async fn queue_now(&self, id: &str, message: QueuedMessage) -> Result<()> {
        let actor = self.actor(id).await?;
        let (text, call) = match message {
            QueuedMessage::Steer(command) => (command.message.clone(), OmpCall::Steer(command)),
            QueuedMessage::FollowUp(command) => {
                (command.message.clone(), OmpCall::FollowUp(command))
            }
        };
        let (_, admitted_by) = self
            .deliver(&actor, move |process| process.call(call))
            .await?;
        self.clear_interrupted(&actor, &admitted_by).await;
        self.consider_title(&actor, text).await;
        Ok(())
    }

    /// What every message of the user goes through (DMN-226): omp started when needed (DMN-070), a root change made
    /// before it reaches omp first (DMN-029), and the send holds `prompting` so a reload never cuts it (DMN-203). The
    /// send also holds the interrupted marks (shared): it is refused once the shutdown began, and a message sent before
    /// marks its turn requested, so the shutdown's marking, which waits for it, counts that turn even before omp
    /// reports it (DMN-370). Returns omp's answer and the process that admitted the message.
    async fn deliver<T: Send + 'static>(
        &self,
        actor: &Arc<Actor>,
        send: impl FnOnce(&dyn AgentProcess) -> Result<T, omp_rpc::Error> + Send + 'static,
    ) -> Result<(T, Arc<dyn AgentProcess>)> {
        let process = self.ensure_running(actor).await?;
        self.roots_before_prompt(actor).await;
        // Conversations a gone process could not take go in before the agent's next work (DMN-113).
        if !lock(&actor.voice_logs).is_empty() {
            self.record_voice(&actor.id).await;
        }
        actor.touch();
        let marks = self.inner.interrupted_marks.read().await;
        if self.inner.shutting_down.load(Ordering::SeqCst) {
            return Err(SupervisorError::ShuttingDown);
        }
        actor.turn_requested.store(true, Ordering::SeqCst);
        let sending = actor.prompting.read().await;
        let receiver = Arc::clone(&process);
        let sent = blocking(move || send(receiver.as_ref())).await;
        drop(sending);
        drop(marks);
        let sent = sent.and_then(|sent| sent.map_err(SupervisorError::from));
        if sent.is_err() {
            actor.turn_requested.store(false, Ordering::SeqCst);
        }
        let sent = sent?;
        actor.touch();
        Ok((sent, process))
    }

    /// Forwards an omp command, starting omp first when needed (DMN-070). Commands do not wait for each other
    /// (DMN-037); omp's error codes are kept (DMN-071).
    pub async fn call(&self, id: &str, call: OmpCall) -> Result<Value> {
        let actor = self.actor(id).await?;
        let process = self.ensure_running(&actor).await?;
        actor.touch();
        let change = match call {
            OmpCall::Fork(_) => Some(SessionChange::Fork),
            OmpCall::NavigateTree(_) => Some(SessionChange::Navigate),
            _ => None,
        };
        let forwarded = Arc::clone(&process);
        let result = blocking(move || forwarded.call(call)).await??;
        actor.touch();
        // `cancelled` (an extension refused) or `aborted` (the summary stopped): nothing moved.
        let moved = result.get("cancelled").and_then(Value::as_bool) != Some(true)
            && result.get("aborted").and_then(Value::as_bool) != Some(true);
        if let Some(change) = change.filter(|_| moved) {
            self.reload_branch(&actor, process, change).await?;
        }
        Ok(result)
    }

    /// Forwards a read-only omp command only when the thread's omp runs, `None` otherwise: it never starts omp and is
    /// no activity of the thread (DMN-214).
    pub async fn call_if_running(&self, id: &str, call: OmpCall) -> Result<Option<Value>> {
        let Some(process) = self.lookup(id).and_then(|actor| actor.process()) else {
            return Ok(None);
        };
        Ok(Some(blocking(move || process.call(call)).await??))
    }

    /// A fork moves the process to a new session file, whose id is stored (DMN-072); a fork or a navigation changes
    /// the branch the transcript shows, which omp announces with no event: the daemon reads the session and its
    /// messages again and records them as a `history` event (DMN-111).
    async fn reload_branch(
        &self,
        actor: &Actor,
        process: Arc<dyn AgentProcess>,
        change: SessionChange,
    ) -> Result<()> {
        let state_process = Arc::clone(&process);
        let state = blocking(move || state_process.call(OmpCall::State)).await??;
        let Some(session_id) = state.get("sessionId").and_then(Value::as_str) else {
            return Err(SupervisorError::Internal(
                "get_state returned no sessionId".into(),
            ));
        };
        let session = SessionInfo {
            session_id: session_id.to_owned(),
            session_file: state
                .get("sessionFile")
                .and_then(Value::as_str)
                .map(str::to_owned),
            resumed: true,
        };
        if change == SessionChange::Fork {
            let (id, session_id) = (actor.id.clone(), session.session_id.clone());
            self.stores(move |inner| inner.threads.set_omp_session_id(&id, &session_id))
                .await?;
        }
        let messages = blocking(move || process.call(OmpCall::Messages)).await??;
        let messages: GetMessagesResult = serde_json::from_value(messages)
            .map_err(|error| SupervisorError::Internal(format!("get_messages: {error}")))?;
        self.push(
            actor,
            ThreadEvent::History {
                session,
                messages: messages.messages,
            },
        );
        Ok(())
    }

    /// Stops every process (DMN-005): closing the `omp-rpc` client closes omp's stdin, then terminates its process
    /// group. Gives up waiting after [`SHUTDOWN_GRACE`] in all, the marking of the interrupted turns (DMN-370) included.
    /// Later starts are refused. The threads whose turn it cuts are marked interrupted first, from the threads
    /// unsettled the moment it begins: an omp that dies with the daemon may end before the marking.
    pub async fn shutdown(&self) {
        let deadline = Instant::now() + SHUTDOWN_GRACE;
        self.inner.shutting_down.store(true, Ordering::SeqCst);
        let unsettled = self.unsettled();
        lock(&self.inner.widget_host).take();
        lock(&self.inner.agent_host).take();
        self.cancel_login(None);
        self.stop_predictor();
        self.mark_interrupted(unsettled).await;
        let actors: Vec<Arc<Actor>> = lock(&self.inner.actors).values().cloned().collect();
        let stops = actors.iter().map(|actor| async move {
            let _lifecycle = actor.lifecycle.lock().await;
            if let Err(error) = self.stop_locked(actor).await {
                warn!(thread = %actor.id, %error, "stopping omp failed");
            }
        });
        if tokio::time::timeout_at(deadline, futures::future::join_all(stops))
            .await
            .is_err()
        {
            warn!("omp processes did not stop within {SHUTDOWN_GRACE:?}");
        }
    }

    /// Stops idle threads and forgets dormant ones every so often (DMN-034, DMN-365) until the supervisor is dropped or
    /// shut down.
    #[must_use]
    pub fn spawn_reaper(&self) -> JoinHandle<()> {
        let inner = Arc::downgrade(&self.inner);
        let period = (self.inner.config.idle_timeout / 4)
            .clamp(Duration::from_secs(1), Duration::from_mins(1));
        tokio::spawn(async move {
            let mut ticker = tokio::time::interval(period);
            ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                ticker.tick().await;
                let Some(supervisor) = Weak::upgrade(&inner).map(|inner| Self { inner }) else {
                    break;
                };
                if supervisor.inner.shutting_down.load(Ordering::SeqCst) {
                    break;
                }
                supervisor.reap_idle().await;
            }
        })
    }

    async fn reap_idle(&self) {
        let timeout = self.inner.config.idle_timeout;
        let actors: Vec<Arc<Actor>> = lock(&self.inner.actors).values().cloned().collect();
        self.reap_predictor(timeout);
        for actor in actors {
            if !actor.is_idle(timeout, Instant::now()) {
                continue;
            }
            let Ok(_lifecycle) = actor.lifecycle.try_lock() else {
                continue;
            };
            if actor.is_idle(timeout, Instant::now()) {
                info!(thread = %actor.id, "stopping idle omp process");
                if let Err(error) = self.stop_locked(&actor).await {
                    warn!(thread = %actor.id, %error, "stopping idle omp failed");
                }
            }
        }
        self.release_dormant(timeout);
    }

    /// Forgets the actors of dormant threads (DMN-365), so their conversation leaves memory; showing one again reads it
    /// from its session file (DMN-359). An actor only the map holds, whose log only it holds, is out of every
    /// subscription, operation and reader: none can reach it but through the map, locked here. They are dropped once
    /// the map is unlocked.
    fn release_dormant(&self, timeout: Duration) {
        let now = Instant::now();
        let released: Vec<Arc<Actor>> = lock(&self.inner.actors)
            .extract_if(|_, actor| {
                Arc::strong_count(actor) == 1
                    && Arc::strong_count(&actor.log) == 1
                    && actor.is_dormant(timeout, now)
            })
            .map(|(_, actor)| actor)
            .collect();
        if !released.is_empty() {
            info!(
                threads = released.len(),
                "released the memory of dormant threads"
            );
        }
    }

    fn lookup(&self, id: &str) -> Option<Arc<Actor>> {
        lock(&self.inner.actors).get(id).cloned()
    }

    async fn actor(&self, id: &str) -> Result<Arc<Actor>> {
        if let Some(actor) = self.lookup(id) {
            return Ok(actor);
        }
        self.thread(id).await?;
        Ok(Arc::clone(
            lock(&self.inner.actors)
                .entry(id.to_owned())
                .or_insert_with(|| Arc::new(Actor::new(id, &self.inner.config))),
        ))
    }

    /// Runs `work` on the thread and workspace stores off the runtime.
    async fn stores<T, E>(
        &self,
        work: impl FnOnce(&Inner) -> Result<T, E> + Send + 'static,
    ) -> Result<T>
    where
        T: Send + 'static,
        E: Send + 'static,
        SupervisorError: From<E>,
    {
        let inner = Arc::clone(&self.inner);
        Ok(blocking(move || work(&inner)).await??)
    }

    /// The thread's records.
    async fn thread(&self, id: &str) -> Result<Thread> {
        let id = id.to_owned();
        self.stores(move |inner| inner.threads.get(&id)).await
    }

    fn push(&self, actor: &Actor, event: ThreadEvent) {
        // Up to ten a second for the spectrum only: they bypass the log, the state and catch-up (DMN-110).
        if let ThreadEvent::Omp {
            frame: RpcNotification::LiveLevels(levels),
        } = event
        {
            let _ = actor.levels.send(levels);
            return;
        }
        let mut tool_end = false;
        let mut voice_ended = false;
        // A (new) process announced the extension's command: conversations it could not take go in now (DMN-113).
        let voice_announced = matches!(
            &event,
            ThreadEvent::Omp { frame: RpcNotification::AvailableCommandsUpdate(update) }
                if update.commands.iter().any(|command| command.name == crate::voice_log::COMMAND)
        );
        // What was said changed, or a session started or ended: the agent gets it with the next request the voice
        // delegates (DMN-116).
        let transcript_changed = matches!(
            &event,
            ThreadEvent::LiveSession { .. }
                | ThreadEvent::Omp {
                    frame: RpcNotification::LiveTranscript(_) | RpcNotification::LiveEnd(_),
                }
        );
        if let ThreadEvent::Omp { frame } = &event {
            match frame {
                // Read-only tools cannot change files: skip the `git status` of a full scan after them (DMN-023).
                RpcNotification::RpcAgentEvent(RpcAgentEvent::ToolExecutionEnd(end)) => {
                    tool_end = !READ_ONLY_TOOLS.contains(&end.tool_name.as_str());
                }
                RpcNotification::CommandOutput(output) => {
                    // The daemon's own root sync and checks answer the daemon, not the user (DMN-029, DMN-200).
                    if Self::take_root_output(actor, &output.text)
                        || Self::take_check_output(actor, &output.text)
                    {
                        return;
                    }
                    if let Some(reason) = crate::omp_mcp::restart_reason(&output.text) {
                        lock(&actor.restart).want(reason);
                    }
                    // The OAuth sign-ins its URLs start; `/mcp reauth`'s end forgets them (DMN-340).
                    lock(&actor.oauth).command_output(&output.text, Instant::now());
                }
                // An OAuth sign-in omp started (DMN-340).
                RpcNotification::ExtensionUiRequest(ExtensionUiRequest::OpenUrl(open)) => {
                    lock(&actor.oauth).opened(&open.url, Instant::now());
                }
                // Someone spoke, or the session changed phase (its delegated work started or ended, a mute): the
                // session is in use (DMN-114).
                RpcNotification::LiveTranscript(_) | RpcNotification::LivePhase(_) => actor.heard(),
                // omp ended the session: the thread may start another (DMN-101), and keeps what was said (DMN-113).
                RpcNotification::LiveEnd(_) => {
                    lock(&actor.voice).take();
                    let lines = actor.log.with_state(|state| {
                        state
                            .live
                            .as_ref()
                            .map_or_default(|live| live.transcript.clone())
                    });
                    if let Some(spoken) = crate::voice_log::Spoken::from_lines(&lines) {
                        lock(&actor.voice_logs).push(spoken);
                        voice_ended = true;
                    }
                }
                _ => {}
            }
        }
        let before = actor.status();
        actor.log.push(event);
        actor.touch();
        if transcript_changed {
            self.keep_live_transcript(actor);
        }
        let after = actor.status();
        if after != before {
            let _ = self.inner.changes.send(actor.id.clone());
        }
        if tool_end {
            let _ = self.inner.tool_ends.send(actor.id.clone());
        }
        // The turn a message asked for ended (DMN-370).
        if after.settled && !before.settled {
            actor.turn_requested.store(false, Ordering::SeqCst);
        }
        self.restart_when_free(actor);
        if after.settled && !before.settled && actor.roots_pending.load(Ordering::SeqCst) {
            let supervisor = self.clone();
            let id = actor.id.clone();
            tokio::spawn(async move {
                if let Err(error) = supervisor.sync_roots(&id).await {
                    warn!(thread = %id, %error, "root sync failed");
                }
            });
        }
        // A conversation just ended, the session settled, or omp announced the extension's command, with conversations
        // waiting (DMN-113).
        if after.settled
            && (voice_ended || voice_announced || !before.settled)
            && !lock(&actor.voice_logs).is_empty()
        {
            let supervisor = self.clone();
            let id = actor.id.clone();
            tokio::spawn(async move { supervisor.record_voice(&id).await });
        }
    }

    /// Writes what was said in the thread's live session to the file omfp's omp extension reads (DMN-116).
    fn keep_live_transcript(&self, actor: &Actor) {
        let lines = actor.log.with_state(|state| {
            state
                .live
                .as_ref()
                .map_or_default(|live| live.transcript.clone())
        });
        let path = self.inner.data.thread_live_transcript(&actor.id);
        if let Err(error) = crate::voice_log::write_transcript(&path, &lines) {
            warn!(thread = %actor.id, %error, "cannot write the live transcript");
        }
    }
}

#[cfg(test)]
mod tests;
