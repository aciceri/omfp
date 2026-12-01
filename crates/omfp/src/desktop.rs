//! `omfp desktop` (M7, spike S-04): a Tauri window on the local daemon of the data directory, found with
//! [`omfp_daemon::discover`] or started in the background (ARC-003), or with `--connect` on another daemon. The window
//! loads the daemon's own UI over http: no bundled assets, no Tauri IPC, no capabilities. Its widgets' web pages are
//! native views over that page (UI-682, `web_views`). Every window of a data directory runs in one process, the first
//! `omfp desktop`'s, so they share one web storage; a later `omfp desktop` waits there for its window to close
//! (UI-225, `instance`).

use std::collections::HashMap;
use std::fmt::Write as _;
use std::hash::{BuildHasher as _, Hasher as _, RandomState};
use std::io::IsTerminal as _;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicI32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError, mpsc};
use std::time::{Duration, Instant};

use anyhow::{Context as _, bail};
use omfp_daemon::paths::DataDir;
use omfp_daemon::theme::default_theme_file;
use omfp_daemon::watch::{self, WatchedFile};
use omfp_protocol::Theme;
use omfp_protocol::method::ThemeSet;
use tauri::webview::{
    DownloadEvent, NewWindowFeatures, NewWindowResponse, PageLoadEvent, PageLoadPayload,
    PermissionKind, PermissionResponse,
};
use tauri::{
    AppHandle, Manager as _, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent,
};

use crate::remote::{
    Connection, Target, data_dir_or_default, reachable, read_token, websocket_url,
};

use instance::{Claim, Client, DaemonPage, Primary, Reply, Request, SmokeWait, WindowSpec};

mod instance;
mod local;
#[cfg(any(target_os = "macos", test))]
mod macos;
#[cfg(target_os = "linux")]
mod menus;
#[cfg(target_os = "linux")]
mod open;
#[cfg(target_os = "linux")]
mod portal;
#[cfg(any(target_os = "linux", target_os = "macos"))]
mod web_views;
#[cfg(target_os = "linux")]
mod zoom;

pub use local::{LocalDaemon, fallback_bind};
#[cfg(target_os = "linux")]
pub use portal::{portal_theme, portal_value, setting_changed};

/// `omfp desktop`.
#[derive(Debug, Clone, PartialEq, Eq, clap::Args)]
pub struct Args {
    /// Opens the window on this daemon (e.g. `https://host:7420`) instead of the local one; the theme file of this
    /// machine is then pushed to it (UI-091, needs --token).
    #[arg(long, value_name = "URL")]
    pub connect: Option<String>,
    /// Access token (DMN-003) [default: the data directory's token file].
    #[arg(long)]
    pub token: Option<String>,
    /// Data directory of the local daemon; also holds the window's web storage (`webview/`) [default: the daemon's,
    /// `$XDG_DATA_HOME/omfp`, else `~/.local/share/omfp`, on macOS `~/Library/Application Support/omfp`].
    #[arg(long)]
    pub data_dir: Option<PathBuf>,
    /// What the window opens on (UI-214).
    #[command(flatten)]
    pub launch: Launch,
    /// Arguments for `omfp daemon` when the local daemon has to be started, e.g. `-- --static-dir ui/dist`.
    #[arg(last = true, value_name = "DAEMON ARGS")]
    pub daemon_args: Vec<String>,
    /// Only checks that `WebKitGTK` can sandbox a web process here (UI-689): run by `omfp desktop` itself, since
    /// `WebKitGTK` aborts the process whose sandbox cannot start.
    #[arg(long, hide = true)]
    pub sandbox_probe: bool,
}

/// What a window opens on (UI-214): an existing thread, or the new thread of a workspace, and the view shown with it.
#[derive(Debug, Clone, Default, PartialEq, Eq, clap::Args)]
pub struct Launch {
    /// Selects this thread in the new window (the tray's waiting threads, UI-218).
    #[arg(long, value_name = "ID", conflicts_with = "workspace")]
    pub thread: Option<String>,
    /// Opens a new thread of this workspace (its id, name or folder), created on its first message (UI-214).
    #[arg(long, value_name = "WORKSPACE")]
    pub workspace: Option<String>,
    /// Shows this view (its id in the workspace's `views.json`) with the thread of --thread or --workspace.
    #[arg(long, value_name = "ID")]
    pub view: Option<String>,
    /// Writes this text in the new thread's composer, unsent.
    #[arg(
        long,
        value_name = "TEXT",
        requires = "workspace",
        conflicts_with = "thread"
    )]
    pub prompt: Option<String>,
}

impl Launch {
    /// A window on `thread` alone.
    #[must_use]
    pub fn thread(thread: &str) -> Self {
        Self {
            thread: Some(thread.to_owned()),
            ..Self::default()
        }
    }

    /// Its fragment parameters, in a fixed order, values percent-encoded.
    fn parameters(&self) -> impl Iterator<Item = String> + '_ {
        [
            ("thread", &self.thread),
            ("workspace", &self.workspace),
            ("view", &self.view),
            ("prompt", &self.prompt),
        ]
        .into_iter()
        .filter_map(|(key, value)| Some(format!("{key}={}", fragment_value(value.as_deref()?))))
    }
}

/// The process environment the defaults depend on.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Env {
    pub xdg_data_home: Option<PathBuf>,
    pub xdg_config_home: Option<PathBuf>,
    pub home: Option<PathBuf>,
}

impl Env {
    fn current() -> Self {
        let var = |name| std::env::var_os(name).map(PathBuf::from);
        Self {
            xdg_data_home: var("XDG_DATA_HOME"),
            xdg_config_home: var("XDG_CONFIG_HOME"),
            home: var("HOME"),
        }
    }
}

/// `OMFP_SMOKE` (TST-033): the window closes itself once the shell is connected and rendered (exit 0), or with exit
/// status 1 after [`SMOKE_DEADLINE`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Smoke {
    /// `OMFP_SMOKE=1`: on an in-process daemon (DMN-004) that stops with the window, so nothing outlives the test.
    InProcess,
    /// `OMFP_SMOKE=local`: on the local daemon, found or started in the background as without the variable.
    Local,
}

impl Smoke {
    /// Reads `OMFP_SMOKE`; unset means a normal window.
    pub fn parse(value: Option<&str>) -> anyhow::Result<Option<Self>> {
        match value {
            None => Ok(None),
            Some("1") => Ok(Some(Self::InProcess)),
            Some("local") => Ok(Some(Self::Local)),
            Some(other) => bail!("OMFP_SMOKE must be `1` or `local`, not `{other}`"),
        }
    }
}

/// How long the smoke check waits for the shell.
#[cfg(not(target_os = "macos"))]
pub const SMOKE_DEADLINE: Duration = Duration::from_secs(60);
/// How long the smoke check waits for the shell: longer on macOS (TST-090), where `WKWebView` throttles a window on a
/// locked screen (about 30 s to get ready).
#[cfg(target_os = "macos")]
pub const SMOKE_DEADLINE: Duration = Duration::from_secs(180);

/// Runs `omfp desktop`; returns the process exit code.
pub fn run(args: &Args) -> anyhow::Result<i32> {
    #[cfg(target_os = "linux")]
    if args.sandbox_probe {
        return web_views::probe();
    }
    let smoke = Smoke::parse(std::env::var("OMFP_SMOKE").ok().as_deref())?;
    let env = Env::current();
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()?;
    let mut in_process = None;
    let (window, browser, data_dir) = if let Some(connect) = &args.connect {
        if !args.daemon_args.is_empty() {
            bail!("daemon arguments after `--` need the local daemon; drop them or --connect");
        }
        let base = connect_base(connect)?;
        let data_dir = data_dir_or_default(
            args.data_dir.clone(),
            env.xdg_data_home.clone(),
            env.home.as_deref(),
        )?;
        match theme_push(&base, args.token.as_deref(), &env) {
            ThemePush::Push { target, file } => {
                runtime.spawn(push_theme(target, file, watch::POLL));
            }
            ThemePush::NeedsToken => note!(
                "omfp desktop: the theme file of this machine is not pushed to {base}: pass --token"
            ),
            ThemePush::NoThemeFile => {}
        }
        (
            window_spec(&base, args.token.as_deref(), false, &args.launch),
            BrowserUrl {
                base,
                token: args.token.clone(),
                token_file: None,
            },
            data_dir,
        )
    } else {
        let plan = LocalDaemon::plan(&args.data_dir, &args.daemon_args, &env)?;
        let (addr, token) = if smoke == Some(Smoke::InProcess) {
            let handle = runtime.block_on(omfp_daemon::start(plan.in_process_config()?))?;
            let started = (handle.addr(), handle.token().expose().to_owned());
            in_process = Some(handle);
            started
        } else {
            let addr = match plan.find_or_start() {
                Ok(addr) => addr,
                // UI-1004: a launch from the Dock or a launcher has no terminal: the window says what went wrong.
                Err(error) if smoke.is_none() => {
                    return show_start_failure(&error, &plan.data_dir);
                }
                Err(error) => return Err(error),
            };
            let token = match &args.token {
                Some(token) => token.clone(),
                None => read_token(&plan.data_dir)?,
            };
            (addr, token)
        };
        let base = local_base(addr)?;
        (
            window_spec(&base, Some(&token), true, &args.launch),
            BrowserUrl {
                base,
                token: Some(token),
                token_file: Some(DataDir::new(&plan.data_dir).token()),
            },
            plan.data_dir,
        )
    };
    // UI-004: a browser can attach to the same daemon.
    println!("{}", browser.line(std::io::stdout().is_terminal()));
    let code = show(window, &data_dir.join("webview"), smoke)?;
    if let Some(handle) = in_process {
        runtime.block_on(handle.shutdown())?;
    }
    Ok(code)
}

/// The lines of the daemon's log the start-failure page shows (UI-1004).
const FAILURE_LOG_LINES: usize = 20;

/// Opens the window on a page saying why the local daemon did not start (UI-1004): the error, the log's path and its
/// last lines; the command then ends with status 1 once the window closes.
fn show_start_failure(error: &anyhow::Error, data_dir: &Path) -> anyhow::Result<i32> {
    note!("omfp desktop: {error:#}");
    let log = DataDir::new(data_dir).daemon_log();
    let text = std::fs::read_to_string(&log).unwrap_or_default();
    let lines: Vec<&str> = text.lines().collect();
    let tail = lines[lines.len().saturating_sub(FAILURE_LOG_LINES)..].join("\n");
    let page = start_failure_page(&format!("{error:#}"), &log, &tail);
    let url = Url::parse(&format!(
        "data:text/html;charset=utf-8,{}",
        percent_encoded(&page)
    ))?;
    show(
        WindowSpec {
            url: url.into(),
            daemon: None,
        },
        &data_dir.join("webview"),
        None,
    )?;
    Ok(1)
}

/// The start-failure page (UI-1004): what failed, where the daemon's log is, its last lines, and what usually fixes it,
/// in the system's colour scheme.
#[must_use]
pub fn start_failure_page(error: &str, log: &Path, tail: &str) -> String {
    let escape = |text: &str| {
        text.replace('&', "&amp;")
            .replace('<', "&lt;")
            .replace('>', "&gt;")
            .replace('"', "&quot;")
    };
    format!(
        "<!doctype html><html><head><meta charset=\"utf-8\"><title>omfp could not start</title>\
         <style>:root{{color-scheme:light dark;font-family:system-ui,sans-serif}}body{{max-width:46rem;margin:3rem auto;\
         padding:0 1.5rem;line-height:1.5}}pre{{white-space:pre-wrap;word-break:break-word;padding:1rem;\
         border:1px solid #8884;border-radius:6px;font-size:.85rem}}code{{word-break:break-all}}</style></head><body>\
         <h1>omfp could not start its daemon</h1><p>{error}</p>\
         <p>Its log is <code>{log}</code>; its last lines:</p><pre>{tail}</pre>\
         <p>Fix what it says, then open omfp again. Data of an older omfp it cannot read can be moved aside: \
         omfp then starts afresh.</p></body></html>",
        error = escape(error),
        log = escape(&log.display().to_string()),
        tail = escape(tail),
    )
}

/// `text` with every byte but ASCII letters and digits as `%XX`, for a `data:` URL.
fn percent_encoded(text: &str) -> String {
    let mut encoded = String::with_capacity(text.len() * 3);
    for byte in text.bytes() {
        if byte.is_ascii_alphanumeric() {
            encoded.push(char::from(byte));
        } else {
            let _ = write!(encoded, "%{byte:02X}");
        }
    }
    encoded
}

/// The base URL of `--connect`: `http(s)://host[:port][/path]`; a URL without a scheme is `http://`.
pub fn connect_base(connect: &str) -> anyhow::Result<Url> {
    let with_scheme = if connect.contains("://") {
        connect.to_owned()
    } else {
        format!("http://{connect}")
    };
    let mut url =
        Url::parse(&with_scheme).with_context(|| format!("--connect: invalid URL `{connect}`"))?;
    if !matches!(url.scheme(), "http" | "https") {
        bail!("--connect: the daemon's UI is an http:// or https:// URL, not `{connect}`");
    }
    url.set_fragment(None);
    url.set_query(None);
    if !url.path().ends_with('/') {
        let path = format!("{}/", url.path());
        url.set_path(&path);
    }
    Ok(url)
}

/// The base URL of the local daemon at `addr` (a daemon on every interface is reached on loopback).
fn local_base(addr: SocketAddr) -> anyhow::Result<Url> {
    Ok(Url::parse(&format!("http://{}/", reachable(addr)))?)
}

/// The URL a window opens: the token in the fragment (never sent to the server, PRT-002), `local=1` when the window
/// runs on the daemon's machine (the app then uses omp's `live_start` for live voice, S-09), and what it opens on:
/// `thread=<id>` (UI-218), `workspace=`, `view=`, `prompt=` (UI-214).
#[must_use]
pub fn window_url(base: &Url, token: Option<&str>, local: bool, launch: &Launch) -> Url {
    let parameters: Vec<String> = token
        .map(|token| format!("token={token}"))
        .into_iter()
        .chain(local.then(|| "local=1".to_owned()))
        .chain(launch.parameters())
        .collect();
    let mut url = base.clone();
    url.set_fragment(
        (!parameters.is_empty())
            .then(|| parameters.join("&"))
            .as_deref(),
    );
    url
}

/// The window `omfp desktop` opens on the daemon at `base` ([`window_url`]), its own new windows on the same daemon.
fn window_spec(base: &Url, token: Option<&str>, local: bool, launch: &Launch) -> WindowSpec {
    WindowSpec {
        url: window_url(base, token, local, launch).into(),
        daemon: Some(DaemonPage {
            base: base.as_str().to_owned(),
            token: token.map(str::to_owned),
            local,
        }),
    }
}

/// The URL of one more window on `daemon` (UI-047, UI-282): its token and local flag, on what `launch` names only.
fn beside(daemon: &DaemonPage, launch: &Launch) -> anyhow::Result<Url> {
    Ok(window_url(
        &Url::parse(&daemon.base)?,
        daemon.token.as_deref(),
        daemon.local,
        launch,
    ))
}

/// A fragment parameter's value percent-encoded as `encodeURIComponent` would, but for `!'()*` too: a prompt keeps
/// its spaces, newlines and non-ASCII text, which a URL's parser would otherwise drop or leave raw.
fn fragment_value(value: &str) -> String {
    let mut encoded = String::with_capacity(value.len());
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            encoded.push(char::from(byte));
        } else {
            let _ = write!(encoded, "%{byte:02X}");
        }
    }
    encoded
}

/// The daemon's URL `omfp desktop` prints for a browser (UI-004).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BrowserUrl {
    pub base: Url,
    pub token: Option<String>,
    /// Where the token is, for the line printed without it.
    pub token_file: Option<PathBuf>,
}

impl BrowserUrl {
    /// The printed line (DMN-181): the URL with the token only to a terminal; to anything else (the daemon's log when
    /// the tray starts the window, a pipe) the URL without it and where the token is.
    #[must_use]
    pub fn line(&self, terminal: bool) -> String {
        if terminal || self.token.is_none() {
            return format!(
                "omfp desktop: {}",
                window_url(&self.base, self.token.as_deref(), false, &Launch::default())
            );
        }
        let from = self
            .token_file
            .as_ref()
            .map(|file| format!(" from {}", file.display()))
            .unwrap_or_default();
        format!("omfp desktop: {} (add #token=<token>{from})", self.base)
    }
}

/// What the window does with a navigation of its page or one of its frames (DMN-182).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Navigation {
    /// The daemon's own origin, or a document without one of its own (`about:`, `blob:`, `data:`).
    Allow,
    /// Another web page or a mail link: a web page loads in a frame (a web frame, UI-677) but the top-level page turns
    /// back from it (UI-678); a new-window request for either opens in the system's browser or mail client.
    External,
    /// Anything else (`file:`, other schemes): cancelled.
    Deny,
}

/// Sorts a navigation of the window on the daemon at `origin` (its serialized origin, `http://127.0.0.1:7420`; DMN-182):
/// the window stays on the daemon's UI.
#[must_use]
pub fn navigation(url: &Url, origin: &str) -> Navigation {
    match url.scheme() {
        "http" | "https" if url.origin().ascii_serialization() == origin => Navigation::Allow,
        "http" | "https" | "mailto" => Navigation::External,
        "about" | "blob" | "data" => Navigation::Allow,
        _ => Navigation::Deny,
    }
}

/// Whether the window saves a download of `url` (UI-791): only a file the daemon's page made itself (a `blob:` URL of
/// `origin`, `:export`); Tauri saves it in the user's Downloads folder, numbering the name rather than replacing a file.
/// Without a handler `WKWebView` cancels every download.
#[must_use]
pub fn saves_download(url: &Url, origin: &str) -> bool {
    url.scheme() == "blob" && url.origin().ascii_serialization() == origin
}

/// What the window does once its top-level page starts loading a URL (UI-678).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PageStart {
    /// A page of the daemon's origin or a document without an origin of its own: it loads.
    Stay,
    /// Another page: the window goes back to the daemon's page it showed last, and `browser`, a web page, opens in the
    /// system's browser.
    Return { browser: Option<Url> },
}

/// Sorts the start of a top-level page load of the window on the daemon at `origin` (UI-678). Neither `WebKitGTK` nor
/// `WKWebView` tells the navigation handler whether a frame or the page navigates, so web pages pass it for the web
/// frames (UI-677); the page loads report the top-level page only, so the window turns back there instead.
#[must_use]
pub fn page_start(url: &Url, origin: &str) -> PageStart {
    match navigation(url, origin) {
        Navigation::Allow => PageStart::Stay,
        Navigation::External => PageStart::Return {
            browser: Some(url.clone()),
        },
        Navigation::Deny => PageStart::Return { browser: None },
    }
}

/// The answer to a permission request of the page at `page` in the window on the daemon at `origin` (DMN-182): the
/// UI's notifications, and on macOS the microphone (live voice, UI-251), only for the daemon's own origin; nothing for
/// another page.
#[must_use]
pub fn permission(kind: PermissionKind, page: &Url, origin: &str) -> PermissionResponse {
    if page.origin().ascii_serialization() != origin {
        return PermissionResponse::Deny;
    }
    match kind {
        PermissionKind::Notifications => PermissionResponse::Allow,
        #[cfg(target_os = "macos")]
        PermissionKind::Microphone => PermissionResponse::Allow,
        _ => PermissionResponse::Default,
    }
}

/// Whether and what to push of the theme file of this machine (UI-091). A local daemon follows that file itself
/// (DMN-075); a daemon reached with `--connect` cannot see it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ThemePush {
    /// Follow `file` and send it to `target` with `theme.set`.
    Push { target: Target, file: PathBuf },
    /// `theme.set` needs the daemon's token.
    NeedsToken,
    /// Neither `XDG_CONFIG_HOME` nor `HOME` is set.
    NoThemeFile,
}

/// The theme push of a window opened with `--connect` on `base`.
#[must_use]
pub fn theme_push(base: &Url, token: Option<&str>, env: &Env) -> ThemePush {
    let Some(token) = token else {
        return ThemePush::NeedsToken;
    };
    match default_theme_file(env.xdg_config_home.clone(), env.home.clone()) {
        Some(file) => ThemePush::Push {
            target: Target {
                url: websocket_url(base.as_str()),
                token: token.to_owned(),
            },
            file,
        },
        None => ThemePush::NoThemeFile,
    }
}

/// Follows `file` (checked every `period` once it settled, DMN-091) and sends every change to `target`'s
/// `theme.set`, a removed file as no theme; runs until the process ends. Failures are reported and the next change
/// is tried again.
pub async fn push_theme(target: Target, file: PathBuf, period: Duration) {
    let mut watched = WatchedFile::new(&file);
    let first = watch::first_read(&mut watched);
    let (sender, mut changes) = tokio::sync::mpsc::unbounded_channel();
    if let Some(change) = first {
        // The receiver is alive: it is dropped only when this function returns.
        let _ = sender.send(change);
    }
    let _watcher = watch::watch(watched, period, sender.clone());
    while let Some(css) = changes.recv().await {
        if let Err(error) = set_theme(&target, css).await {
            note!(
                "omfp desktop: cannot push the theme {} to {}: {error:#}",
                file.display(),
                target.url
            );
        }
    }
}

async fn set_theme(target: &Target, css: Option<String>) -> anyhow::Result<()> {
    let mut connection = Connection::open(target).await?;
    connection.call::<ThemeSet>(Theme { css }).await?;
    connection.close().await
}

/// The page state the smoke check polls, a function of `wait` (a CSS selector or `null`): the shell is connected and
/// shows its main area — a view, or the first run's welcome when omp can use no model (UI-500) —, whether `wait` matches
/// an element, and the color scheme the page sees.
const PROBE: &str = r#"((wait) => {
  const q = (s) => document.querySelector(s);
  return {
    ready: !!q("[data-testid=view], [data-testid=welcome]") && !q("[data-testid=connection-banner]"),
    waited: wait === null || !!q(wait),
    scheme: matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light",
    href: location.href,
    rtcPeerConnection: typeof RTCPeerConnection,
    notification: typeof Notification === "function" ? Notification.permission : "undefined",
    mediaDevices: typeof navigator.mediaDevices,
    smoke: document.body.dataset.smoke ?? null,
  };
})"#;

/// How long `omfp desktop` waits for the process showing its data directory's windows to open its window (UI-225).
const CLAIM_TIMEOUT: Duration = Duration::from_secs(30);

/// Shows `window` (UI-225): in this process when no other one shows the windows of the web storage `webview_data` (it
/// then runs the event loop until its last window closes), else in that process, waiting until the window closes.
/// Returns the window's exit status: 1 when its smoke check (`smoke`) failed.
fn show(window: WindowSpec, webview_data: &Path, smoke: Option<Smoke>) -> anyhow::Result<i32> {
    let request = Request {
        protocol: instance::PROTOCOL,
        version: env!("CARGO_PKG_VERSION").to_owned(),
        window,
        smoke: smoke.map(|_| SmokeWait {
            scheme: std::env::var("OMFP_SMOKE_SCHEME").ok(),
            wait: std::env::var("OMFP_SMOKE_WAIT").ok(),
        }),
    };
    match instance::claim(webview_data, &request, CLAIM_TIMEOUT)? {
        Claim::Forwarded(forwarded) => {
            note!(
                "omfp desktop: the window opened in the omfp desktop process of {} (pid {})",
                webview_data.display(),
                forwarded.pid()
            );
            forwarded.wait(|state| println!("OMFP_SMOKE_READY {state}"))
        }
        Claim::Primary(primary) => host(primary, request, webview_data),
    }
}

/// Runs the windows of the web storage `webview_data` (UI-225): opens `first`'s, then the windows other `omfp desktop`s
/// ask `primary` for, until the last one closes. Returns the exit status of `first`'s window.
fn host(primary: Primary, first: Request, webview_data: &Path) -> anyhow::Result<i32> {
    // UI-222: the Dock's and the app switcher's icon, registered before AppKit starts (a folder otherwise).
    #[cfg(target_os = "macos")]
    if !macos::register_app_icon() {
        note!("omfp desktop: cannot set the app icon");
    }
    // UI-689: whether the web pages' processes can be sandboxed, found while the first window loads.
    #[cfg(target_os = "linux")]
    web_views::check_sandbox();
    let builder = tauri::Builder::default();
    // UI-281, UI-282: the app menu with New Window and the zoom items on their macOS keys.
    #[cfg(target_os = "macos")]
    let builder = macos::with_app_menu(builder);
    let app = builder.build(tauri::generate_context!())?;
    let windows = Windows::new(
        app.handle().clone(),
        #[cfg(target_os = "linux")]
        webview_data.to_path_buf(),
        // UI-250, UI-686: the windows' data store, and their native pages' own.
        #[cfg(target_os = "macos")]
        [
            macos::data_store_identifier(webview_data)?,
            macos::data_store_identifier(&webview_data.join("web-pages"))?,
        ],
    );
    app.manage(windows.clone());
    let code = Arc::new(AtomicI32::new(0));
    windows.open(first.window, first.smoke, Owner::Process(Arc::clone(&code)))?;
    let listening = primary.serve({
        let windows = windows.clone();
        move |request, client| windows.open_for(request, client)
    });
    let exit = app.run_return(move |_, event| {
        if matches!(event, tauri::RunEvent::Exit) {
            windows.exit();
        }
    });
    drop(listening);
    Ok(exit.max(code.load(Ordering::SeqCst)))
}

/// Who waits for a window (UI-225).
#[derive(Debug)]
enum Owner {
    /// The window of this process's own `omfp desktop`: its exit status is the process's.
    Process(Arc<AtomicI32>),
    /// The window of another `omfp desktop`, which hears that it opened, is ready and closed; the window closes when
    /// that `omfp desktop` stops.
    Client(Client),
    /// A window the windows opened themselves (UI-047, UI-282): nobody waits for it.
    Nobody,
}

impl Owner {
    fn opened(&self) {
        if let Self::Client(client) = self {
            client.send(&Reply::Opened {
                pid: std::process::id(),
            });
        }
    }

    fn refuse(&self, error: &anyhow::Error) {
        if let Self::Client(client) = self {
            client.send(&Reply::Refused {
                reason: format!("no window: {error:#}"),
            });
        }
    }

    fn ready(&self, state: &str) {
        match self {
            Self::Process(_) => println!("OMFP_SMOKE_READY {state}"),
            Self::Client(client) => {
                client.send(&Reply::Ready {
                    state: state.to_owned(),
                });
            }
            Self::Nobody => {}
        }
    }

    fn closed(self, code: i32) {
        match self {
            Self::Process(status) => status.store(code, Ordering::SeqCst),
            Self::Client(client) => {
                client.send(&Reply::Closed { code });
            }
            Self::Nobody => {}
        }
    }
}

/// An open window.
struct Shown {
    owner: Owner,
    /// The daemon its new windows open on (UI-047, UI-282).
    daemon: Option<DaemonPage>,
    /// Its exit status: 1 once its smoke check failed.
    code: i32,
    /// UI-195: the settings portal's colour scheme, followed while the window is open.
    #[cfg(target_os = "linux")]
    _color_scheme: Option<portal::ColorScheme>,
    /// UI-281: its page zoom.
    #[cfg(target_os = "macos")]
    zoom: f64,
}

/// The windows of this process (UI-225), shared by their handlers and the app's state.
#[derive(Clone)]
struct Windows(Arc<WindowsState>);

struct WindowsState {
    app: AppHandle,
    /// The web storage of every window (`<data-dir>/webview/`), their native pages' in `web-pages/` (UI-682).
    #[cfg(target_os = "linux")]
    webview_data: PathBuf,
    /// UI-250, UI-686: the windows' data store and their native pages' own.
    #[cfg(target_os = "macos")]
    stores: [[u8; 16]; 2],
    /// The number of the last window made: a window's label must be unique.
    made: AtomicU64,
    shown: Mutex<HashMap<String, Shown>>,
}

impl Windows {
    fn new(
        app: AppHandle,
        #[cfg(target_os = "linux")] webview_data: PathBuf,
        #[cfg(target_os = "macos")] stores: [[u8; 16]; 2],
    ) -> Self {
        Self(Arc::new(WindowsState {
            app,
            #[cfg(target_os = "linux")]
            webview_data,
            #[cfg(target_os = "macos")]
            stores,
            made: AtomicU64::new(0),
            shown: Mutex::default(),
        }))
    }

    fn shown(&self) -> MutexGuard<'_, HashMap<String, Shown>> {
        self.0.shown.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Opens the window another `omfp desktop` asked for (UI-225), on the main thread. Once the event loop ended the
    /// client is dropped unanswered, and claims again.
    fn open_for(&self, request: Request, client: Client) {
        if request.version != env!("CARGO_PKG_VERSION") {
            note!(
                "omfp desktop: a window of omfp {} opens in this omfp {} process",
                request.version,
                env!("CARGO_PKG_VERSION")
            );
        }
        let windows = self.clone();
        let _ = self.0.app.run_on_main_thread(move || {
            if let Err(error) = windows.open(request.window, request.smoke, Owner::Client(client)) {
                note!("omfp desktop: no window: {error:#}");
            }
        });
    }

    /// Opens a window on `spec` for `owner`, which hears that it opened, its smoke check (`smoke`, TST-033) and its
    /// close. On the main thread.
    fn open(&self, spec: WindowSpec, smoke: Option<SmokeWait>, owner: Owner) -> anyhow::Result<()> {
        let label = format!("window-{}", self.0.made.fetch_add(1, Ordering::Relaxed) + 1);
        let built = Url::parse(&spec.url)
            .map_err(anyhow::Error::from)
            .and_then(|url| self.build(&label, url));
        let window = match built {
            Ok(window) => window,
            Err(error) => {
                owner.refuse(&error);
                return Err(error);
            }
        };
        owner.opened();
        if let Owner::Client(client) = &owner {
            let (windows, label) = (self.clone(), label.clone());
            client.on_gone(move || windows.close(&label));
        }
        window.on_window_event({
            let (windows, label) = (self.clone(), label.clone());
            move |event| {
                if matches!(event, WindowEvent::Destroyed) {
                    windows.closed(&label);
                }
            }
        });
        let shown = Shown {
            owner,
            daemon: spec.daemon,
            code: 0,
            #[cfg(target_os = "linux")]
            _color_scheme: portal::follow_color_scheme(&window),
            #[cfg(target_os = "macos")]
            zoom: 1.0,
        };
        self.shown().insert(label, shown);
        if let Some(smoke) = smoke {
            smoke_check(window, smoke, self.clone());
        }
        Ok(())
    }

    /// Builds the window `label` on `url`.
    fn build(&self, label: &str, url: Url) -> anyhow::Result<WebviewWindow> {
        // The window stays on the daemon's UI (DMN-182): its origin is the only one granted anything.
        let origin = url.origin().ascii_serialization();
        // The top-level page, as its loads report it (the permission handler must not call into the webview).
        let page = Arc::new(Mutex::new(url.clone()));
        // The secret of the scripts the window gives its page (DMN-182): macOS's notifications, Linux's zoom, the web
        // views.
        let nonce = page_nonce();
        // UI-686: macOS's web views, reached from the navigation handler, which exists before the window.
        #[cfg(target_os = "macos")]
        let views = web_views::SharedViews::default();
        let builder =
            WebviewWindowBuilder::new(&self.0.app, label, WebviewUrl::External(url.clone()))
                .title("omfp")
                .inner_size(1280.0, 800.0)
                // TRM-109: WebKitGTK refuses `navigator.clipboard.readText`, the terminal's Ctrl+Shift+V, unless the page
                // may read the clipboard. The window only shows the daemon's UI (DMN-182), whose widgets can already run
                // commands. WKWebView has no such setting: on macOS, Cmd+V pastes through the Edit menu.
                .enable_clipboard_access()
                .on_page_load(on_page_load(Arc::clone(&page), origin.clone(), url))
                // WebKitGTK denies requests nobody handles: allow the UI's thread notifications. WKWebView answers an
                // unhandled media request with its own prompt on every page load: grant the microphone (live voice,
                // UI-251); macOS still asks the user once per app through TCC (the embedded Info.plist's
                // NSMicrophoneUsageDescription). Only the daemon's page gets them (DMN-182).
                .on_permission_request({
                    let (page, origin) = (Arc::clone(&page), origin.clone());
                    move |_, kind| {
                        let page = page.lock().unwrap_or_else(PoisonError::into_inner);
                        permission(kind, &page, &origin)
                    }
                })
                .on_navigation(navigation_handler(
                    origin.clone(),
                    #[cfg(target_os = "macos")]
                    nonce.clone(),
                    #[cfg(target_os = "macos")]
                    Arc::clone(&views),
                ))
                .on_new_window(new_window_handler(
                    origin.clone(),
                    self.clone(),
                    label.to_owned(),
                ))
                .on_download(download_handler(origin.clone()));
        // Per data directory: two daemons on the same port never share the window's storage (UI-005). WebKitGTK takes
        // a directory, the same web context for every window of the process (UI-225); WKWebView ignores it and takes
        // a data store identifier instead (UI-250, macOS 14+).
        #[cfg(target_os = "linux")]
        let builder = builder.data_directory(self.0.webview_data.clone());
        // UI-283: the page zoom, which WebKitGTK has on no key and no wheel and the Linux window on no menu. UI-682:
        // web views over the page. UI-380: pages opened without a click (a login's page). UI-1005: omfp's menus only.
        #[cfg(target_os = "linux")]
        let builder = builder
            .initialization_script(zoom::zoom_script(&origin, &nonce))
            .initialization_script(open::open_script(&origin, &nonce))
            .initialization_script(menus::menus_script(&origin))
            .initialization_script(web_views::script(
                &origin,
                &nonce,
                web_views::Transport::Handler,
            ));
        // WKWebView has no web notifications: the daemon's page gets a `Notification` whose notifications the window
        // posts to the system's notification center (UI-252).
        #[cfg(target_os = "macos")]
        let builder = builder
            .data_store_identifier(self.0.stores[0])
            .initialization_script(macos::notification_script(&origin, &nonce))
            .initialization_script(web_views::script(
                &origin,
                &nonce,
                web_views::Transport::Frames,
            ));
        // UI-512: the system accent the `accent` theme derives from, which the page cannot read itself.
        #[cfg(target_os = "macos")]
        let builder = match macos::system_accent() {
            Some(accent) => builder.initialization_script(macos::accent_script(&origin, &accent)),
            None => builder,
        };
        let window = builder.build()?;
        #[cfg(target_os = "linux")]
        if let Err(error) = zoom::follow_zoom(&window, &nonce) {
            eprintln!("omfp desktop: no page zoom: {error}");
        }
        #[cfg(target_os = "linux")]
        open::follow_open(&window, &nonce, origin.clone());
        #[cfg(target_os = "linux")]
        web_views::follow(
            &window,
            origin,
            &nonce,
            &self.0.webview_data.join("web-pages"),
        );
        // UI-686: the native pages' own data store, committed at exit like the window's (UI-250).
        #[cfg(target_os = "macos")]
        web_views::start(&views, &window, origin, self.0.stores[1]);
        Ok(window)
    }

    /// The window `label` closed: its owner hears it, with its exit status.
    fn closed(&self, label: &str) {
        let shown = self.shown().remove(label);
        if let Some(shown) = shown {
            shown.owner.closed(shown.code);
        }
    }

    /// Closes the window `label`, if still open, like the user would: the `omfp desktop` waiting for it stopped.
    fn close(&self, label: &str) {
        if let Some(window) = self.0.app.get_webview_window(label)
            && let Err(error) = window.close()
        {
            note!("omfp desktop: cannot close a window whose omfp desktop stopped: {error}");
        }
    }

    /// The smoke check found the window `label` ready, in `state`.
    fn ready(&self, label: &str, state: &str) {
        if let Some(shown) = self.shown().get(label) {
            shown.owner.ready(state);
        }
    }

    /// The smoke check of the window `label` failed: it exits with status 1.
    fn fail(&self, label: &str) {
        if let Some(shown) = self.shown().get_mut(label) {
            shown.code = 1;
        }
    }

    /// The app exits: on macOS once `WebKit` committed the web storage (UI-250, UI-686); the owners of the windows
    /// still open hear them closed.
    fn exit(&self) {
        #[cfg(target_os = "macos")]
        for store in &self.0.stores {
            macos::commit_local_storage(store);
        }
        let shown: Vec<Shown> = self.shown().drain().map(|(_, shown)| shown).collect();
        for shown in shown {
            shown.owner.closed(shown.code);
        }
    }

    /// Opens one more window on the daemon of the window `label`, on what `launch` names (UI-047, UI-282); nobody
    /// waits for it. Later on the main thread, never inside the handler asking for it.
    fn open_beside(&self, label: &str, launch: &Launch) {
        let daemon = self
            .shown()
            .get(label)
            .and_then(|shown| shown.daemon.clone());
        let Some(daemon) = daemon else {
            note!("omfp desktop: no new window beside a window on no daemon");
            return;
        };
        let url = match beside(&daemon, launch) {
            Ok(url) => url,
            Err(error) => {
                note!("omfp desktop: no new window: {error:#}");
                return;
            }
        };
        let spec = WindowSpec {
            url: url.into(),
            daemon: Some(daemon),
        };
        let windows = self.clone();
        if let Err(error) = self.0.app.run_on_main_thread(move || {
            if let Err(error) = windows.open(spec, None, Owner::Nobody) {
                note!("omfp desktop: no new window: {error:#}");
            }
        }) {
            note!("omfp desktop: no new window: {error}");
        }
    }

    /// The label of the window with the keyboard focus, else of any window.
    #[cfg(target_os = "macos")]
    fn focused(&self) -> Option<String> {
        let labels: Vec<String> = self.shown().keys().cloned().collect();
        labels
            .iter()
            .find(|label| {
                self.0
                    .app
                    .get_webview_window(label)
                    .is_some_and(|window| window.is_focused().unwrap_or(false))
            })
            .or(labels.first())
            .cloned()
    }

    /// UI-282: the File menu's New Window, on the daemon of the window with the focus.
    #[cfg(target_os = "macos")]
    fn open_beside_focused(&self) {
        if let Some(label) = self.focused() {
            self.open_beside(&label, &Launch::default());
        }
    }

    /// UI-281: the View menu's zoom items, on the window with the focus.
    #[cfg(target_os = "macos")]
    fn zoom_focused(&self, step: Zoom) {
        let Some(label) = self.focused() else {
            return;
        };
        let Some(window) = self.0.app.get_webview_window(&label) else {
            return;
        };
        let mut shown = self.shown();
        let Some(shown) = shown.get_mut(&label) else {
            return;
        };
        let next = zoomed(shown.zoom, step);
        match window.set_zoom(next) {
            Ok(()) => shown.zoom = next,
            Err(error) => note!("omfp desktop: cannot zoom: {error}"),
        }
    }
}

/// The window's new-window handler: `target="_blank"` links and `window.open` never make a second webview; a thread
/// link of the daemon's page opens one more window of `windows` beside the window `label`, on that thread (UI-047),
/// other pages go to the browser. The same on Linux and macOS: Tauri's handlers, no platform code.
fn new_window_handler(
    origin: String,
    windows: Windows,
    label: String,
) -> impl Fn(Url, NewWindowFeatures) -> NewWindowResponse<tauri::Wry> + Send + 'static {
    move |url, _| {
        if let Some(thread) = linked_thread(&url, &origin) {
            windows.open_beside(&label, &Launch::thread(&thread));
        } else if opens_externally(&url, &origin) {
            crate::tray::open_in_browser(url.as_str());
        }
        NewWindowResponse::Deny
    }
}

/// The window's download handler (UI-791): `:export`'s file, in the Downloads folder.
fn download_handler(
    origin: String,
) -> impl Fn(tauri::Webview, DownloadEvent<'_>) -> bool + Send + Sync + 'static {
    move |_, event| match event {
        DownloadEvent::Requested { url, .. } => saves_download(&url, &origin),
        _ => true,
    }
}

/// The window's navigation handler (DMN-182): [`follow`], and on macOS first the page's notifications (UI-252) and its
/// web views' messages (UI-686), navigations of hidden frames signed with `nonce`.
fn navigation_handler(
    origin: String,
    #[cfg(target_os = "macos")] nonce: String,
    #[cfg(target_os = "macos")] views: web_views::SharedViews,
) -> impl Fn(&Url) -> bool + Send + 'static {
    move |url| {
        #[cfg(target_os = "macos")]
        if let Some(allowed) =
            macos::on_notify(url, &nonce).or_else(|| web_views::on_navigation(&views, url, &nonce))
        {
            return allowed;
        }
        follow(url, &origin)
    }
}

/// Whether a navigation of the window's page or of one of its frames loads (DMN-182): the daemon's own pages, documents
/// without an origin of their own and other web pages, for the web frames (UI-677) — the top-level page turns back from
/// those once it starts loading one (UI-678, [`page_start`]). Every other navigation is cancelled without a word, a
/// `mailto:` link too: neither `WebKitGTK` nor `WKWebView` tells Tauri whether a frame or the page navigates, and a
/// widget's frame must not open the mail client at every render of every window.
fn follow(url: &Url, origin: &str) -> bool {
    match navigation(url, origin) {
        Navigation::Allow => true,
        Navigation::External => matches!(url.scheme(), "http" | "https"),
        Navigation::Deny => false,
    }
}

/// The window's page-load handler: records the top-level page in `page` (the permission handler reads it) and, when it
/// starts loading a page off the daemon's origin, turns back to the daemon's page it showed last (`home` until then),
/// opening a web page in the system's browser (UI-678).
fn on_page_load(
    page: Arc<Mutex<Url>>,
    origin: String,
    home: Url,
) -> impl Fn(WebviewWindow, PageLoadPayload<'_>) + Send + Sync + 'static {
    let home = Mutex::new(home);
    move |window, payload| {
        let url = payload.url();
        *page.lock().unwrap_or_else(PoisonError::into_inner) = url.clone();
        if payload.event() != PageLoadEvent::Started {
            return;
        }
        let mut home = home.lock().unwrap_or_else(PoisonError::into_inner);
        match page_start(url, &origin) {
            PageStart::Stay if url.origin().ascii_serialization() == origin => *home = url.clone(),
            PageStart::Stay => {}
            PageStart::Return { browser } => {
                if let Some(browser) = browser {
                    crate::tray::open_in_browser(browser.as_str());
                }
                if let Err(error) = window.navigate(home.clone()) {
                    note!("omfp desktop: cannot go back to {home}: {error}");
                }
            }
        }
    }
}

/// Whether a new-window request (`target="_blank"`, `window.open`) goes to the system (DMN-182): an external web page
/// or mail link does; the window never opens a second webview.
fn opens_externally(url: &Url, origin: &str) -> bool {
    navigation(url, origin) == Navigation::External
}

/// The thread a new-window request of the daemon's own page names (`#thread=<id>`, UI-047): a thread link the user
/// opens in a new window. `None` for every other request.
fn linked_thread(url: &Url, origin: &str) -> Option<String> {
    if url.origin().ascii_serialization() != origin {
        return None;
    }
    // The fragment's parameters, decoded as a query's.
    let mut parameters = url.clone();
    parameters.set_query(Some(url.fragment()?));
    parameters
        .query_pairs()
        .find(|(key, _)| key == "thread")
        .map(|(_, thread)| thread.trim().to_owned())
        .filter(|thread| !thread.is_empty())
}

/// A zoom command of the window: the macOS View menu's Zoom In, Zoom Out and Actual Size (UI-281), the Linux page's
/// zoom keys and wheel (UI-283).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Zoom {
    In,
    Out,
    Reset,
}

/// The window's page zoom levels (UI-281, UI-283), the browsers' steps from 50 % to 300 %.
const ZOOM_LEVELS: [f64; 13] = [
    0.5, 0.67, 0.75, 0.8, 0.9, 1.0, 1.1, 1.25, 1.5, 1.75, 2.0, 2.5, 3.0,
];

/// The page zoom after `zoom` at `current` (UI-281): the next level up or down, the ends staying, or 100 %.
#[must_use]
pub fn zoomed(current: f64, zoom: Zoom) -> f64 {
    const SAME: f64 = 1e-6;
    match zoom {
        Zoom::In => ZOOM_LEVELS
            .into_iter()
            .find(|level| *level > current + SAME)
            .unwrap_or(current),
        Zoom::Out => ZOOM_LEVELS
            .into_iter()
            .rev()
            .find(|level| *level < current - SAME)
            .unwrap_or(current),
        Zoom::Reset => 1.0,
    }
}

/// The secret of a window's initialization scripts (DMN-182): only the scripts it gives its top-level page on the
/// daemon's origin know it, so a frame of another origin cannot reach the window through them (macOS's notifications,
/// UI-252; Linux's zoom, UI-283). 32 hex digits.
fn page_nonce() -> String {
    random_bytes().iter().fold(String::new(), |mut hex, byte| {
        let _ = write!(hex, "{byte:02x}");
        hex
    })
}

/// 16 random bytes: each `RandomState` has its own random keys, so two hashes of nothing are random.
fn random_bytes() -> [u8; 16] {
    let random = || RandomState::new().build_hasher().finish().to_le_bytes();
    let mut id = [0; 16];
    id[..8].copy_from_slice(&random());
    id[8..].copy_from_slice(&random());
    id
}

/// Polls [`PROBE`] every 100 ms; once the shell is ready (and the page's color scheme is `scheme`, when given:
/// `OMFP_SMOKE_SCHEME`; and an element matches the CSS selector `wait`, when given: `OMFP_SMOKE_WAIT`) has the window's
/// owner print `OMFP_SMOKE_READY <state>` and closes the window like the user would (exit 0), else closes it with exit
/// status 1 after [`SMOKE_DEADLINE`], saying the last state.
fn smoke_check(window: WebviewWindow, smoke: SmokeWait, windows: Windows) {
    let SmokeWait { scheme, wait } = smoke;
    let probe = format!("{PROBE}({})", serde_json::Value::from(wait));
    std::thread::spawn(move || {
        let deadline = Instant::now() + SMOKE_DEADLINE;
        let mut last = String::new();
        while Instant::now() < deadline {
            let (sender, receiver) = mpsc::channel();
            if window
                .eval_with_callback(&probe, move |json| {
                    let _ = sender.send(json);
                })
                .is_err()
            {
                break;
            }
            if let Ok(json) = receiver.recv_timeout(Duration::from_secs(2)) {
                let ready = serde_json::from_str::<serde_json::Value>(&json).is_ok_and(|state| {
                    state["ready"] == true
                        && state["waited"] == true
                        && scheme
                            .as_ref()
                            .is_none_or(|scheme| state["scheme"] == **scheme)
                });
                last = json;
                if ready {
                    // UI-689: the web processes of this process, sandboxed or not; UI-697: whether the keys go to the
                    // page; for the tests.
                    #[cfg(target_os = "linux")]
                    let last = with_page_focus(&with_web_processes(&last), &window);
                    windows.ready(window.label(), &last);
                    if window.close().is_ok() {
                        return;
                    }
                    break;
                }
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        note!("omfp desktop: the shell was not ready: {last}");
        windows.fail(window.label());
        if window.close().is_err() {
            window.app_handle().exit(1);
        }
    });
}

/// The smoke state `json` with `pageFocus` (UI-697): whether the window's page is its window's focus widget, where the
/// keys go, whatever the window's own focus; `null` when GTK did not answer.
#[cfg(target_os = "linux")]
fn with_page_focus(json: &str, window: &WebviewWindow) -> String {
    use gtk::prelude::WidgetExt as _;
    let Ok(serde_json::Value::Object(mut state)) = serde_json::from_str(json) else {
        return json.to_owned();
    };
    let (sender, receiver) = mpsc::channel();
    let asked = window.with_webview(move |webview| {
        let _ = sender.send(webview.inner().is_focus());
    });
    let focus = asked
        .ok()
        .and_then(|()| receiver.recv_timeout(Duration::from_secs(2)).ok());
    state.insert("pageFocus".to_owned(), focus.into());
    serde_json::Value::Object(state).to_string()
}

/// The smoke state `json` with `webProcesses`: every `WebKitWebProcess` this process started, directly or through
/// `bubblewrap`, and whether it is sandboxed (UI-689): in a mount namespace of its own, under a seccomp filter.
#[cfg(target_os = "linux")]
fn with_web_processes(json: &str) -> String {
    let Ok(serde_json::Value::Object(mut state)) = serde_json::from_str(json) else {
        return json.to_owned();
    };
    let read = |pid: u32, file: &str| std::fs::read_to_string(format!("/proc/{pid}/{file}")).ok();
    let own_namespace = std::fs::read_link("/proc/self/ns/mnt").ok();
    let processes: Vec<(u32, u32)> = std::fs::read_dir("/proc")
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| entry.file_name().to_str()?.parse().ok())
        .filter_map(|pid| Some((pid, parent(&read(pid, "stat")?)?)))
        .collect();
    let mut ours = vec![std::process::id()];
    let mut web = Vec::new();
    // Breadth first from this process: the processes are few, the tree shallow.
    let mut at = 0;
    while let Some(&from) = ours.get(at) {
        at += 1;
        for (pid, _) in processes.iter().filter(|(_, of)| *of == from) {
            ours.push(*pid);
            // The name in `stat` is cut to 15 bytes; the command line has the executable's whole path.
            if read(*pid, "cmdline").is_some_and(|line| line.contains("WebKitWebProcess")) {
                let sandboxed = std::fs::read_link(format!("/proc/{pid}/ns/mnt")).ok()
                    != own_namespace
                    && read(*pid, "status").and_then(|status| seccomp_mode(&status)) == Some(2);
                web.push(serde_json::json!({ "pid": pid, "sandboxed": sandboxed }));
            }
        }
    }
    state.insert("webProcesses".to_owned(), web.into());
    serde_json::Value::Object(state).to_string()
}

/// The parent of a process from its `/proc/<pid>/stat`: `pid (name) state ppid …`, the name possibly holding spaces
/// and parentheses.
#[cfg(any(target_os = "linux", test))]
fn parent(stat: &str) -> Option<u32> {
    stat.rsplit_once(')')?
        .1
        .split_whitespace()
        .nth(1)?
        .parse()
        .ok()
}

/// The seccomp mode of `/proc/<pid>/status` (0 none, 2 a filter).
#[cfg(any(target_os = "linux", test))]
fn seccomp_mode(status: &str) -> Option<u8> {
    status
        .lines()
        .find_map(|line| line.strip_prefix("Seccomp:"))?
        .trim()
        .parse()
        .ok()
}

#[cfg(test)]
mod tests {
    use std::ffi::OsString;
    use std::sync::Arc;

    use clap::Parser as _;
    use omfp_daemon::agent::FakeLauncher;
    use omfp_daemon::config::Config;
    use omfp_daemon::git::FakeGit;
    use omfp_daemon::{Ports, start_with};
    use omfp_protocol::Empty;
    use omfp_protocol::method::ThemeGet;

    use super::*;

    // spec: UI-1004
    #[test]
    fn a_daemon_that_cannot_start_shows_its_error_and_log_tail_in_a_data_url_page() {
        let page = start_failure_page(
            "omfp daemon exited (exit status: 1), see /d/daemon.log",
            Path::new("/d/daemon.log"),
            "cannot open the database: <schema 10>",
        );
        for shown in [
            "omfp could not start its daemon",
            "omfp daemon exited (exit status: 1), see /d/daemon.log",
            "<code>/d/daemon.log</code>",
            "cannot open the database: &lt;schema 10&gt;",
        ] {
            assert!(page.contains(shown), "{shown:?} missing: {page}");
        }
        let url = Url::parse(&format!(
            "data:text/html;charset=utf-8,{}",
            percent_encoded(&page)
        ))
        .unwrap();
        assert_eq!(navigation(&url, "http://127.0.0.1:7420"), Navigation::Allow);
        assert!(!url.as_str().contains('<'), "{url}");
    }

    #[derive(Debug, clap::Parser)]
    struct Line {
        #[command(flatten)]
        args: Args,
    }

    fn parse(line: &[&str]) -> Args {
        Line::try_parse_from(std::iter::once("desktop").chain(line.iter().copied()))
            .unwrap()
            .args
    }

    fn env(home: &Path) -> Env {
        Env {
            xdg_data_home: None,
            xdg_config_home: None,
            home: Some(home.to_path_buf()),
        }
    }

    fn strings(args: &[OsString]) -> Vec<String> {
        args.iter()
            .map(|arg| arg.to_string_lossy().into_owned())
            .collect()
    }

    // spec: ARC-003, DMN-128
    #[test]
    fn arguments_after_the_separator_go_to_the_daemon() {
        let args = parse(&[
            "--data-dir",
            "/d",
            "--",
            "--static-dir",
            "/web",
            "--bind",
            "127.0.0.1:0",
        ]);
        assert_eq!(args.data_dir, Some(PathBuf::from("/d")));
        assert_eq!(
            args.daemon_args,
            ["--static-dir", "/web", "--bind", "127.0.0.1:0"]
        );
        let plan = LocalDaemon::plan(
            &args.data_dir,
            &args.daemon_args,
            &env(Path::new("/home/u")),
        )
        .unwrap();
        assert_eq!(plan.data_dir, PathBuf::from("/d"));
        assert!(plan.explicit_bind);
        assert_eq!(
            strings(&plan.command_line(None)),
            [
                "daemon",
                "--tray",
                "--no-wait",
                "--data-dir",
                "/d",
                "--static-dir",
                "/web",
                "--bind",
                "127.0.0.1:0"
            ]
        );
        // Passed after `--` already: not twice, which clap would refuse.
        let no_wait = LocalDaemon::plan(
            &Some("/d".into()),
            &["--no-wait".into()],
            &env(Path::new("/home/u")),
        )
        .unwrap();
        assert_eq!(
            strings(&no_wait.command_line(None)),
            ["daemon", "--tray", "--data-dir", "/d", "--no-wait"]
        );
        assert!(LocalDaemon::plan(&None, &["--no-such-flag".into()], &Env::default()).is_err());
    }

    // spec: ARC-003, DMN-002
    #[test]
    fn the_daemon_is_planned_like_omfp_daemon_resolves_it() {
        let home = tempfile::tempdir().unwrap();
        let plan = LocalDaemon::plan(&None, &[], &env(home.path())).unwrap();
        let home_data = home.path().join(omfp_daemon::config::HOME_DATA);
        assert_eq!(plan.data_dir, home_data.join("omfp"));
        assert_eq!(plan.bind, omfp_daemon::config::DEFAULT_BIND);
        assert!(!plan.explicit_bind);

        // The daemon's data directory may come after `--` instead, and the config file sets the bind address.
        let config = home.path().join(".config/omfp");
        std::fs::create_dir_all(&config).unwrap();
        std::fs::write(
            config.join("config.toml"),
            "[daemon]\nbind = \"127.0.0.1:7500\"\n",
        )
        .unwrap();
        let plan = LocalDaemon::plan(
            &None,
            &["--data-dir".into(), "/other".into()],
            &env(home.path()),
        )
        .unwrap();
        assert_eq!(plan.data_dir, PathBuf::from("/other"));
        assert_eq!(plan.bind, "127.0.0.1:7500".parse().unwrap());
        assert!(!plan.explicit_bind);
        assert_eq!(
            strings(&plan.command_line(Some("127.0.0.1:0".parse().unwrap()))),
            [
                "daemon",
                "--tray",
                "--no-wait",
                "--bind",
                "127.0.0.1:0",
                "--data-dir",
                "/other"
            ]
        );

        let twice = LocalDaemon::plan(
            &Some("/d".into()),
            &["--data-dir".into(), "/e".into()],
            &env(home.path()),
        );
        assert!(twice.unwrap_err().to_string().contains("twice"));
    }

    // spec: ARC-003, UI-004
    #[test]
    fn window_urls_carry_the_token_and_the_local_flag_in_the_fragment() {
        let local = local_base("127.0.0.1:7420".parse().unwrap()).unwrap();
        assert_eq!(
            window_url(&local, Some("t0k"), true, &Launch::default()).as_str(),
            "http://127.0.0.1:7420/#token=t0k&local=1"
        );
        assert_eq!(
            window_url(&local, Some("t0k"), false, &Launch::default()).as_str(),
            "http://127.0.0.1:7420/#token=t0k"
        );
        assert_eq!(
            local_base("0.0.0.0:7420".parse().unwrap())
                .unwrap()
                .as_str(),
            "http://127.0.0.1:7420/"
        );

        for (given, expected) in [
            ("https://omfp.example.com", "https://omfp.example.com/"),
            ("http://host:7420/", "http://host:7420/"),
            ("host:7420", "http://host:7420/"),
            (
                "https://example.com/proxy?x=1#token=old",
                "https://example.com/proxy/",
            ),
        ] {
            assert_eq!(connect_base(given).unwrap().as_str(), expected, "{given}");
        }
        let remote = connect_base("https://omfp.example.com").unwrap();
        assert_eq!(
            window_url(&remote, Some("t0k"), false, &Launch::default()).as_str(),
            "https://omfp.example.com/#token=t0k"
        );
        assert_eq!(
            window_url(&remote, None, false, &Launch::default()).as_str(),
            "https://omfp.example.com/"
        );
        assert!(connect_base("ws://host:7420").is_err());
        assert!(connect_base("http://").is_err());
    }

    // spec: UI-218
    #[test]
    fn a_window_on_a_thread_names_it_in_the_fragment() {
        let local = local_base("127.0.0.1:7420".parse().unwrap()).unwrap();
        assert_eq!(
            window_url(&local, Some("t0k"), true, &Launch::thread("th-1")).as_str(),
            "http://127.0.0.1:7420/#token=t0k&local=1&thread=th-1"
        );
        assert_eq!(
            window_url(&local, None, false, &Launch::thread("a&b=c#d%")).as_str(),
            "http://127.0.0.1:7420/#thread=a%26b%3Dc%23d%25"
        );
        let args = parse(&["--thread", "th-1", "--data-dir", "/d"]);
        assert_eq!(args.launch, Launch::thread("th-1"));
    }

    // spec: UI-214
    #[test]
    fn a_window_on_a_workspace_names_it_its_view_and_prompt_in_the_fragment() {
        let remote = connect_base("https://omfp.example.com").unwrap();
        let args = parse(&[
            "--connect",
            "https://omfp.example.com",
            "--workspace",
            "Home",
            "--view",
            "web",
            "--prompt",
            "Sì, due\nrighe & più",
        ]);
        assert_eq!(
            window_url(&remote, None, false, &args.launch).as_str(),
            "https://omfp.example.com/#workspace=Home&view=web&prompt=S%C3%AC%2C%20due%0Arighe%20%26%20pi%C3%B9"
        );
        assert_eq!(
            window_url(
                &remote,
                Some("t"),
                false,
                &parse(&["--thread", "t1", "--view", "v"]).launch
            )
            .as_str(),
            "https://omfp.example.com/#token=t&thread=t1&view=v"
        );
        // A window opens on one thread: an existing one or a workspace's new one; a prompt goes to the new one.
        let refused = |line: &[&str]| {
            Line::try_parse_from(std::iter::once("desktop").chain(line.iter().copied())).is_err()
        };
        assert!(refused(&["--thread", "t1", "--workspace", "Home"]));
        assert!(refused(&["--thread", "t1", "--prompt", "hi"]));
        assert!(refused(&["--prompt", "hi"]));
        assert!(!refused(&["--view", "web"]));
    }

    // spec: DMN-181, UI-004
    #[test]
    fn the_printed_url_carries_the_token_only_to_a_terminal() {
        let browser = BrowserUrl {
            base: local_base("127.0.0.1:7420".parse().unwrap()).unwrap(),
            token: Some("t0k".into()),
            token_file: Some(PathBuf::from("/data/omfp/token")),
        };
        assert_eq!(
            browser.line(true),
            "omfp desktop: http://127.0.0.1:7420/#token=t0k"
        );
        assert_eq!(
            browser.line(false),
            "omfp desktop: http://127.0.0.1:7420/ (add #token=<token> from /data/omfp/token)"
        );
        let remote = BrowserUrl {
            base: connect_base("https://omfp.example.com").unwrap(),
            token: Some("t0k".into()),
            token_file: None,
        };
        assert_eq!(
            remote.line(false),
            "omfp desktop: https://omfp.example.com/ (add #token=<token>)"
        );
        let without = BrowserUrl {
            token: None,
            ..remote
        };
        assert_eq!(
            without.line(false),
            "omfp desktop: https://omfp.example.com/"
        );
    }

    // spec: DMN-182, UI-677
    #[test]
    fn the_window_stays_on_the_daemons_origin() {
        let origin = "http://127.0.0.1:7420";
        let url = |text: &str| Url::parse(text).unwrap();
        for (target, expected, loads) in [
            (
                "http://127.0.0.1:7420/#token=t&local=1",
                Navigation::Allow,
                true,
            ),
            ("http://127.0.0.1:7420/widgets/k/x", Navigation::Allow, true),
            ("about:blank", Navigation::Allow, true),
            ("blob:http://127.0.0.1:7420/1234", Navigation::Allow, true),
            // Web frames (UI-677): other web pages load in a frame; the page turns back from them (UI-678).
            ("https://example.com/docs", Navigation::External, true),
            ("http://127.0.0.1:7421/", Navigation::External, true),
            ("http://localhost:7420/", Navigation::External, true),
            ("mailto:someone@example.com", Navigation::External, false),
            ("file:///etc/passwd", Navigation::Deny, false),
            ("omfp-notify:?title=x", Navigation::Deny, false),
        ] {
            assert_eq!(navigation(&url(target), origin), expected, "{target}");
            // Navigations of the page or a frame never reach the system; new windows do when they are external.
            assert_eq!(follow(&url(target), origin), loads, "{target}");
            assert_eq!(
                opens_externally(&url(target), origin),
                expected == Navigation::External,
                "{target}"
            );
        }
    }

    // spec: UI-047
    #[test]
    fn a_thread_link_opened_in_a_new_window_names_its_thread() {
        let origin = "http://127.0.0.1:7420";
        let url = |text: &str| Url::parse(text).unwrap();
        for (target, thread) in [
            ("http://127.0.0.1:7420/#thread=01ABC", Some("01ABC")),
            (
                "http://127.0.0.1:7420/#local=1&thread=a%20b%26c",
                Some("a b&c"),
            ),
            ("http://127.0.0.1:7420/", None),
            ("http://127.0.0.1:7420/#thread=", None),
            ("http://127.0.0.1:7420/#token=t&local=1", None),
            ("http://127.0.0.1:7421/#thread=01ABC", None),
            ("https://example.com/#thread=01ABC", None),
        ] {
            assert_eq!(
                linked_thread(&url(target), origin).as_deref(),
                thread,
                "{target}"
            );
        }
        // The thread a window opens on (UI-218) reads back whatever its id holds.
        let window = window_url(
            &url("http://127.0.0.1:7420/"),
            Some("t"),
            true,
            &Launch::thread("a&b=c#d%"),
        );
        assert_eq!(linked_thread(&window, origin).as_deref(), Some("a&b=c#d%"));
    }

    // spec: UI-791
    #[test]
    fn the_window_saves_only_the_files_its_page_made() {
        let origin = "http://127.0.0.1:7420";
        let url = |text: &str| Url::parse(text).unwrap();
        for (target, saves) in [
            ("blob:http://127.0.0.1:7420/8d5c1f2e", true),
            ("blob:http://127.0.0.1:7421/8d5c1f2e", false),
            ("blob:https://example.com/8d5c1f2e", false),
            ("http://127.0.0.1:7420/files/k/notes.md", false),
            ("data:text/markdown,hello", false),
            ("https://example.com/file.zip", false),
        ] {
            assert_eq!(saves_download(&url(target), origin), saves, "{target}");
        }
    }

    // spec: UI-678
    #[test]
    fn the_top_level_page_turns_back_from_another_origin_and_the_browser_opens_it() {
        let origin = "http://127.0.0.1:7420";
        let url = |text: &str| Url::parse(text).unwrap();
        for page in [
            "http://127.0.0.1:7420/#token=t&local=1",
            "http://127.0.0.1:7420/?thread=t1",
            "about:blank",
        ] {
            assert_eq!(page_start(&url(page), origin), PageStart::Stay, "{page}");
        }
        for page in [
            "https://example.com/docs",
            "http://localhost:5173/",
            "http://127.0.0.1:7421/",
        ] {
            assert_eq!(
                page_start(&url(page), origin),
                PageStart::Return {
                    browser: Some(url(page))
                },
                "{page}"
            );
        }
        assert_eq!(
            page_start(&url("file:///etc/passwd"), origin),
            PageStart::Return { browser: None }
        );
    }

    // spec: DMN-182, UI-251
    #[test]
    fn only_the_daemons_page_gets_permissions() {
        let origin = "http://127.0.0.1:7420";
        let daemon = Url::parse("http://127.0.0.1:7420/#token=t").unwrap();
        let other = Url::parse("https://example.com/").unwrap();
        assert_eq!(
            permission(PermissionKind::Notifications, &daemon, origin),
            PermissionResponse::Allow
        );
        assert_eq!(
            permission(PermissionKind::Geolocation, &daemon, origin),
            PermissionResponse::Default
        );
        for kind in [
            PermissionKind::Notifications,
            PermissionKind::Microphone,
            PermissionKind::Camera,
        ] {
            assert_eq!(
                permission(kind, &other, origin),
                PermissionResponse::Deny,
                "{kind:?}"
            );
        }
        #[cfg(target_os = "macos")]
        assert_eq!(
            permission(PermissionKind::Microphone, &daemon, origin),
            PermissionResponse::Allow
        );
    }

    // spec: TST-033
    #[test]
    fn the_smoke_variable_picks_the_daemon() {
        assert_eq!(Smoke::parse(None).unwrap(), None);
        assert_eq!(Smoke::parse(Some("1")).unwrap(), Some(Smoke::InProcess));
        assert_eq!(Smoke::parse(Some("local")).unwrap(), Some(Smoke::Local));
        assert!(Smoke::parse(Some("yes")).is_err());
    }

    // spec: UI-091
    #[test]
    fn only_a_connected_window_with_a_token_pushes_the_theme_file() {
        let base = connect_base("https://omfp.example.com").unwrap();
        let env = Env {
            xdg_config_home: Some("/xdg".into()),
            ..env(Path::new("/home/u"))
        };
        assert_eq!(
            theme_push(&base, Some("t0k"), &env),
            ThemePush::Push {
                target: Target {
                    url: "wss://omfp.example.com/api/ws".into(),
                    token: "t0k".into()
                },
                file: "/xdg/omfp/theme.css".into(),
            }
        );
        assert_eq!(theme_push(&base, None, &env), ThemePush::NeedsToken);
        assert_eq!(
            theme_push(&base, Some("t0k"), &Env::default()),
            ThemePush::NoThemeFile
        );
    }

    // spec: UI-091
    #[tokio::test]
    async fn the_theme_file_follows_to_the_connected_daemon() {
        let dir = tempfile::tempdir().unwrap();
        let ports = Ports::fake(
            Arc::new(FakeLauncher::new()),
            Arc::new(FakeGit::new()),
            Vec::new(),
        );
        let daemon = start_with(Config::loopback(&dir.path().join("data"), &[]), ports)
            .await
            .unwrap();
        let target = Target {
            url: format!("ws://{}/api/ws", daemon.addr()),
            token: daemon.token().expose().to_owned(),
        };
        let file = dir.path().join("theme.css");
        std::fs::write(&file, ":root { --omfp-primary: #123456; }").unwrap();
        let pusher = tokio::spawn(push_theme(
            target.clone(),
            file.clone(),
            Duration::from_millis(20),
        ));

        let theme = |css: Option<&'static str>| {
            let target = target.clone();
            async move {
                loop {
                    let mut connection = Connection::open(&target).await.unwrap();
                    let theme = connection.call::<ThemeGet>(Empty {}).await.unwrap();
                    if theme.css.as_deref() == css {
                        return;
                    }
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
            }
        };
        let within = |future| tokio::time::timeout(Duration::from_secs(10), future);
        within(theme(Some(":root { --omfp-primary: #123456; }")))
            .await
            .unwrap();
        std::fs::write(&file, ":root { --omfp-primary: #654321; }").unwrap();
        within(theme(Some(":root { --omfp-primary: #654321; }")))
            .await
            .unwrap();
        std::fs::remove_file(&file).unwrap();
        within(theme(None)).await.unwrap();

        pusher.abort();
        daemon.shutdown().await.unwrap();
    }

    // spec: UI-281
    #[test]
    fn zoom_steps_through_the_browsers_levels() {
        assert_eq!(zoomed(1.0, Zoom::In), 1.1);
        assert_eq!(zoomed(1.0, Zoom::Out), 0.9);
        assert_eq!(zoomed(2.5, Zoom::Reset), 1.0);
        // A level between two steps goes to the next one either way.
        assert_eq!(zoomed(1.2, Zoom::In), 1.25);
        assert_eq!(zoomed(1.2, Zoom::Out), 1.1);
        // The ends stay.
        assert_eq!(zoomed(3.0, Zoom::In), 3.0);
        assert_eq!(zoomed(0.5, Zoom::Out), 0.5);
        let mut level = 1.0;
        let mut ins = Vec::new();
        for _ in 0..8 {
            level = zoomed(level, Zoom::In);
            ins.push(level);
        }
        assert_eq!(ins, [1.1, 1.25, 1.5, 1.75, 2.0, 2.5, 3.0, 3.0]);
    }

    // spec: UI-282, UI-047
    #[test]
    fn a_new_window_opens_on_the_same_daemon() {
        let base = Url::parse("http://127.0.0.1:7420/").unwrap();
        let launch = Launch {
            thread: None,
            workspace: Some("w".to_owned()),
            view: Some("v".to_owned()),
            prompt: Some("p".to_owned()),
        };
        let first = window_spec(&base, Some("s"), true, &launch);
        assert_eq!(
            first.url,
            "http://127.0.0.1:7420/#token=s&local=1&workspace=w&view=v&prompt=p"
        );
        let daemon = first.daemon.unwrap();
        // The same daemon and token, not what the first window opened on.
        assert_eq!(
            beside(&daemon, &Launch::default()).unwrap().as_str(),
            "http://127.0.0.1:7420/#token=s&local=1"
        );
        // UI-047: a thread link's window, on its thread.
        assert_eq!(
            beside(&daemon, &Launch::thread("t1")).unwrap().as_str(),
            "http://127.0.0.1:7420/#token=s&local=1&thread=t1"
        );
        // `--connect` without a token: neither a token nor the local flag.
        let connected = window_spec(
            &Url::parse("https://host:7420/").unwrap(),
            None,
            false,
            &Launch::default(),
        );
        assert_eq!(
            beside(&connected.daemon.unwrap(), &Launch::default())
                .unwrap()
                .as_str(),
            "https://host:7420/"
        );
    }

    // spec: UI-689
    #[test]
    fn a_process_is_read_from_its_stat_and_status() {
        assert_eq!(
            parent("4242 (WebKitNetwork) S 4200 4242 4200 0 -1"),
            Some(4200)
        );
        // A name with spaces and parentheses.
        assert_eq!(parent("7 (a (b) c) R 1 7 7 0"), Some(1));
        assert_eq!(parent("garbage"), None);
        let status = "Name:\tbwrap\nNoNewPrivs:\t1\nSeccomp:\t2\nSeccomp_filters:\t1\n";
        assert_eq!(seccomp_mode(status), Some(2));
        assert_eq!(seccomp_mode("Name:\tx\n"), None);
    }
}
