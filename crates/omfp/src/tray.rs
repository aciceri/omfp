//! The daemon's tray icon (DMN-128..130, UI-217..219): `omfp daemon --tray` runs the TypeScript daemon as its child
//! and shows it in the tray, following the daemon's thread index over the protocol (`index` topic, [`remote`]). The
//! model (status, menu, window command) is here; Linux shows it as a KDE/freedesktop `StatusNotifierItem` with a
//! `com.canonical.dbusmenu` menu over gio's D-Bus API ([`sni`]).

use std::collections::HashMap;
use std::ffi::OsString;
use std::io::{BufRead as _, BufReader, Write as _};
use std::net::SocketAddr;
use std::os::unix::process::CommandExt as _;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use anyhow::{Context as _, bail};
use rustix::process::{Pid, Signal, getpid, kill_process};
use serde_json::json;
use signal_hook::consts::signal::{SIGHUP, SIGINT, SIGTERM};

use crate::browser::spawn_detached;
use crate::daemon;
use crate::remote::{Connection, Target};

mod sni;

/// What the tray reads of a thread in the daemon's index (`ThreadSummary` of the protocol).
#[derive(Debug, Clone, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadSummary {
    pub id: String,
    /// `""` until the first message.
    pub title: String,
    pub needs_attention: bool,
    /// Idle with nothing queued or pending.
    pub settled: bool,
    pub process: Process,
    #[serde(default)]
    pub archived_at: Option<i64>,
    pub updated_at: i64,
}

/// A thread's process state: `stopped`, `starting`, `running` or `failed`.
#[derive(Debug, Clone, PartialEq, Eq, serde::Deserialize)]
pub struct Process {
    pub state: String,
}

/// What the tray shows of the thread index (UI-217): non-archived threads, those whose agent works, and those waiting
/// for the user (newest first).
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct TrayStatus {
    pub threads: usize,
    pub running: usize,
    pub need_you: Vec<NeedsYou>,
}

/// A thread waiting for the user.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NeedsYou {
    pub id: String,
    pub title: String,
}

/// The tray icon (UI-219).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TrayIcon {
    /// No agent works and nobody waits.
    Idle,
    /// At least one agent works.
    Running,
    /// At least one thread waits for the user.
    NeedsYou,
}

impl TrayStatus {
    /// The status of `threads` as the left column counts them (UI-020): attention first, then a working process
    /// (starting, or running and not settled).
    #[must_use]
    pub fn of(threads: &[ThreadSummary]) -> Self {
        let live: Vec<&ThreadSummary> = threads
            .iter()
            .filter(|thread| thread.archived_at.is_none())
            .collect();
        let mut waiting: Vec<&ThreadSummary> = live
            .iter()
            .copied()
            .filter(|thread| thread.needs_attention)
            .collect();
        waiting.sort_by_key(|thread| std::cmp::Reverse(thread.updated_at));
        Self {
            threads: live.len(),
            running: live
                .iter()
                .filter(|thread| {
                    !thread.needs_attention
                        && match thread.process.state.as_str() {
                            "starting" => true,
                            "running" => !thread.settled,
                            _ => false,
                        }
                })
                .count(),
            need_you: waiting
                .into_iter()
                .map(|thread| NeedsYou {
                    id: thread.id.clone(),
                    title: thread.title.clone(),
                })
                .collect(),
        }
    }

    /// The icon: a thread waiting for the user wins over a working one.
    #[must_use]
    pub fn icon(&self) -> TrayIcon {
        if !self.need_you.is_empty() {
            TrayIcon::NeedsYou
        } else if self.running > 0 {
            TrayIcon::Running
        } else {
            TrayIcon::Idle
        }
    }

    /// The menu's status line and the tooltip: `N threads · N running · N need you`.
    #[must_use]
    pub fn summary(&self) -> String {
        let threads = if self.threads == 1 {
            "1 thread".to_owned()
        } else {
            format!("{} threads", self.threads)
        };
        let need_you = if self.need_you.len() == 1 {
            "1 needs you".to_owned()
        } else {
            format!("{} need you", self.need_you.len())
        };
        format!("{threads} · {} running · {need_you}", self.running)
    }

    /// The threads whose work the quit interrupts: working or waiting for the user.
    #[must_use]
    pub fn busy(&self) -> usize {
        self.running + self.need_you.len()
    }

    /// `Quit daemon (stops N running threads)`, or `Quit daemon` when nothing is busy (DMN-130).
    #[must_use]
    pub fn quit_label(&self) -> String {
        match self.busy() {
            0 => "Quit daemon".to_owned(),
            1 => "Quit daemon (stops 1 running thread)".to_owned(),
            busy => format!("Quit daemon (stops {busy} running threads)"),
        }
    }
}

/// What a menu entry does.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Action {
    /// A new window on the daemon (`omfp desktop`).
    NewWindow,
    /// The daemon's UI in the browser, with its token.
    OpenInBrowser,
    /// A new window on this thread (`omfp desktop --thread <id>`).
    OpenThread(String),
    /// Stops the daemon (DMN-130).
    Quit,
}

/// One entry of the dbusmenu.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MenuItem {
    pub id: i32,
    /// The dbusmenu label (`_` doubled: a single one marks a mnemonic); empty for a separator.
    pub label: String,
    pub enabled: bool,
    pub separator: bool,
    pub action: Option<Action>,
}

const NEW_WINDOW: i32 = 1;
const OPEN_IN_BROWSER: i32 = 2;
const STATUS: i32 = 3;
const QUIT: i32 = 4;
const SEPARATOR_TOP: i32 = 5;
const SEPARATOR_BOTTOM: i32 = 6;
/// The first id of a thread entry.
const FIRST_THREAD_ID: i32 = 100;
/// Longer thread titles are cut with an ellipsis.
const TITLE_CHARS: usize = 60;

/// Stable menu ids of the waiting threads: a thread keeps its id while it stays in the menu, so a click on a menu the
/// host shows from an older layout never opens another thread.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ThreadIds {
    ids: HashMap<String, i32>,
    next: i32,
}

impl Default for ThreadIds {
    fn default() -> Self {
        Self {
            ids: HashMap::new(),
            next: FIRST_THREAD_ID,
        }
    }
}

impl ThreadIds {
    /// The ids of `threads`, new ones numbered on; threads no longer listed lose theirs.
    fn assign(&mut self, threads: &[NeedsYou]) -> Vec<i32> {
        let mut ids = HashMap::with_capacity(threads.len());
        let assigned = threads
            .iter()
            .map(|thread| {
                let id = self.ids.get(&thread.id).copied().unwrap_or_else(|| {
                    let id = self.next;
                    self.next += 1;
                    id
                });
                ids.insert(thread.id.clone(), id);
                id
            })
            .collect();
        self.ids = ids;
        assigned
    }
}

/// The tray menu (UI-218): `New window`, `Open in browser`, the status line (not clickable), the threads waiting for
/// the user, `Quit daemon`.
#[must_use]
pub fn menu(status: &TrayStatus, ids: &mut ThreadIds) -> Vec<MenuItem> {
    let item = |id, label: String, action: Option<Action>| MenuItem {
        id,
        enabled: action.is_some(),
        label,
        separator: false,
        action,
    };
    let separator = |id| MenuItem {
        id,
        label: String::new(),
        enabled: true,
        separator: true,
        action: None,
    };
    let mut items = vec![
        item(NEW_WINDOW, "New window".into(), Some(Action::NewWindow)),
        item(
            OPEN_IN_BROWSER,
            "Open in browser".into(),
            Some(Action::OpenInBrowser),
        ),
        separator(SEPARATOR_TOP),
        item(STATUS, status.summary(), None),
    ];
    let thread_ids = ids.assign(&status.need_you);
    items.extend(status.need_you.iter().zip(thread_ids).map(|(thread, id)| {
        item(
            id,
            format!("◆ {}", menu_label(&thread.title)),
            Some(Action::OpenThread(thread.id.clone())),
        )
    }));
    items.push(separator(SEPARATOR_BOTTOM));
    items.push(item(QUIT, status.quit_label(), Some(Action::Quit)));
    items
}

/// A thread title as a dbusmenu label: `New thread` before the first message (as the UI shows it), cut to
/// [`TITLE_CHARS`], underscores doubled.
fn menu_label(title: &str) -> String {
    let title = title.trim();
    let title = if title.is_empty() {
        "New thread"
    } else {
        title
    };
    let mut label: String = title.chars().take(TITLE_CHARS).collect();
    if title.chars().nth(TITLE_CHARS).is_some() {
        label.push('…');
    }
    label.replace('_', "__")
}

/// The command line of a new window on the daemon of `data_dir` listening on `addr`, on `thread` when given
/// (UI-218): `omfp desktop` finds the daemon there.
#[must_use]
pub fn window_command(
    data_dir: &std::path::Path,
    addr: SocketAddr,
    thread: Option<&str>,
) -> Vec<OsString> {
    let mut line = vec![
        OsString::from("desktop"),
        "--data-dir".into(),
        data_dir.as_os_str().to_owned(),
    ];
    if let Some(thread) = thread {
        line.extend(["--thread".into(), thread.into()]);
    }
    line.extend(["--".into(), "--listen".into(), addr.to_string().into()]);
    line
}

/// What the tray acts on: this executable (for new windows), the daemon's data directory, address and UI URL.
#[derive(Debug, Clone)]
struct Daemon {
    exe: PathBuf,
    data_dir: PathBuf,
    addr: SocketAddr,
    /// The UI's URL with the token in the fragment.
    url: String,
}

impl Daemon {
    /// Runs a menu entry's action; `open_in_browser` opens the UI's URL.
    fn act(&self, action: &Action, open_in_browser: impl FnOnce(&str)) {
        match action {
            Action::NewWindow => self.open_window(None),
            Action::OpenThread(thread) => self.open_window(Some(thread)),
            Action::OpenInBrowser => open_in_browser(&self.url),
            Action::Quit => {
                note!("omfp daemon: quit from the tray");
                // The way SIGTERM stops it (DMN-130): the icon goes first, then the daemon stops.
                let _ = kill_process(getpid(), Signal::TERM);
            }
        }
    }

    /// `omfp desktop --data-dir <dir> [--thread <id>] -- --listen <addr>`, detached like the daemon itself.
    fn open_window(&self, thread: Option<&str>) {
        spawn_detached(
            Command::new(&self.exe).args(window_command(&self.data_dir, self.addr, thread)),
            "omfp desktop",
            "omfp daemon",
        );
    }
}

/// How long the tray waits before it looks again for the daemon's index, or for a session bus once its bus closed.
const RECONNECT: Duration = Duration::from_secs(2);

/// `omfp daemon --tray <args>` (DMN-128): runs the daemon's program with `args` as a child in its own process group,
/// passes on the line it prints once it listens, shows the tray while it runs, and forwards SIGTERM, SIGINT and
/// SIGHUP (as SIGTERM) to it, removing the icon first; returns the daemon's exit status.
pub fn run_daemon(args: &[OsString]) -> anyhow::Result<i32> {
    // Before the child: a stop during its start reaches it too.
    let mut signals = signal_hook::iterator::Signals::new([SIGTERM, SIGINT, SIGHUP])
        .context("cannot handle signals")?;
    let program = daemon::current_program();
    let mut child = Command::new(&program)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .process_group(0)
        .spawn()
        .with_context(|| format!("cannot run {}", program.display()))?;
    let pid = Pid::from_child(&child);
    let tray: Arc<Mutex<Option<sni::Tray>>> = Arc::default();
    let stopping = Arc::new(AtomicBool::new(false));
    std::thread::spawn({
        let tray = Arc::clone(&tray);
        let stopping = Arc::clone(&stopping);
        move || {
            for signal in signals.forever() {
                stopping.store(true, Ordering::SeqCst);
                drop(tray.lock().unwrap_or_else(PoisonError::into_inner).take());
                let forward = if signal == SIGINT {
                    Signal::INT
                } else {
                    Signal::TERM
                };
                let _ = kill_process(pid, forward);
            }
        }
    });

    let mut stdout = BufReader::new(child.stdout.take().expect("a piped stdout"));
    let mut line = String::new();
    let ready = stdout
        .read_line(&mut line)
        .ok()
        .and_then(|_| daemon::parse_ready(&line));
    let Some((addr, token)) = ready else {
        let _ = kill_process(pid, Signal::TERM);
        let status = child.wait()?;
        bail!(
            "the daemon {} did not say where it listens ({status}): it printed {line:?}",
            program.display()
        );
    };
    // The line, then the rest of the daemon's stdout, goes on to this process's (DMN-355: never a panic).
    let _ = std::io::stdout().write_all(line.as_bytes());
    let _ = std::io::stdout().flush();
    std::thread::spawn(move || std::io::copy(&mut stdout, &mut std::io::stdout()));

    let addr = daemon::reachable(addr);
    let data_dir = match daemon::option_value(args, "--data") {
        Some(dir) => Some(PathBuf::from(dir)),
        None => daemon::default_data_dir(std::env::var_os("HOME").map(PathBuf::from).as_deref()),
    };
    let target = Target {
        url: format!("ws://{addr}/api/ws"),
        token: token.clone(),
    };
    let index = Arc::new(sni::Index::default());
    std::thread::spawn({
        let index = Arc::clone(&index);
        let stopping = Arc::clone(&stopping);
        move || follow(&target, &index, &stopping)
    });
    match (data_dir.map(std::path::absolute), std::env::current_exe()) {
        (Some(Ok(data_dir)), Ok(exe)) => {
            let target = Daemon {
                exe,
                data_dir,
                addr,
                url: format!("http://{addr}/#token={token}"),
            };
            let started = sni::Tray::start(target, index);
            let mut shown = tray.lock().unwrap_or_else(PoisonError::into_inner);
            if !stopping.load(Ordering::SeqCst) {
                *shown = started;
            }
        }
        (_, Err(error)) => note!("omfp daemon: no tray icon, cannot find this executable: {error}"),
        _ => note!(
            "omfp daemon: no tray icon, cannot determine the data directory: pass --data, or set HOME"
        ),
    }

    let status = child.wait()?;
    drop(tray.lock().unwrap_or_else(PoisonError::into_inner).take());
    note!("omfp daemon: the daemon stopped ({status})");
    Ok(status.code().unwrap_or_else(|| {
        128 + std::os::unix::process::ExitStatusExt::signal(&status).unwrap_or(0)
    }))
}

/// Follows the daemon's `index` topic at `target` into `index` for as long as the process runs, connecting again
/// after [`RECONNECT`] when the connection fails; a failure is said once until the next success, and not at all once
/// the daemon is `stopping`.
fn follow(target: &Target, index: &sni::Index, stopping: &AtomicBool) {
    let mut said = false;
    loop {
        let error = subscribe(target, &mut |threads| {
            said = false;
            index.update(threads);
        });
        if !said && !stopping.load(Ordering::SeqCst) {
            note!("omfp daemon: the tray cannot follow the daemon's threads: {error:#}");
            said = true;
        }
        std::thread::sleep(RECONNECT);
    }
}

/// Subscribes to `index` on a connection to `target` and gives every new thread list to `threads`, resubscribing
/// after `resync_required` (PRT-023); returns only when the connection fails.
fn subscribe(target: &Target, threads: &mut impl FnMut(Vec<ThreadSummary>)) -> anyhow::Error {
    let mut run = || -> anyhow::Result<()> {
        let mut connection = Connection::open(target)?;
        loop {
            let result = connection.call("subscribe", &json!({ "topic": "index" }))?;
            let mut list: Vec<ThreadSummary> =
                serde_json::from_value(result["state"]["threads"].clone())
                    .context("subscribe: unexpected index snapshot")?;
            threads(list.clone());
            loop {
                let frame = connection.frame()?;
                if frame["topic"] != "index" {
                    continue;
                }
                if frame["type"] == "resync_required" {
                    break;
                }
                let event = &frame["event"];
                match event["kind"].as_str() {
                    Some("thread_upserted") => {
                        let thread: ThreadSummary = serde_json::from_value(event["thread"].clone())
                            .context("unexpected thread_upserted")?;
                        match list.iter_mut().find(|known| known.id == thread.id) {
                            Some(known) => *known = thread,
                            None => list.push(thread),
                        }
                    }
                    Some("thread_removed") => {
                        list.retain(|known| event["threadId"] != known.id.as_str());
                    }
                    _ => continue,
                }
                threads(list.clone());
            }
        }
    };
    match run() {
        Ok(()) => anyhow::anyhow!("the subscription ended"),
        Err(error) => error,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    pub(super) fn thread(id: &str, title: &str, process: &str) -> ThreadSummary {
        ThreadSummary {
            id: id.into(),
            title: title.into(),
            needs_attention: false,
            settled: true,
            process: Process {
                state: process.into(),
            },
            archived_at: None,
            updated_at: 1,
        }
    }

    pub(super) fn working(id: &str) -> ThreadSummary {
        ThreadSummary {
            settled: false,
            ..thread(id, id, "running")
        }
    }

    pub(super) fn waiting(id: &str, title: &str, updated_at: i64) -> ThreadSummary {
        ThreadSummary {
            needs_attention: true,
            settled: false,
            updated_at,
            ..thread(id, title, "running")
        }
    }

    // spec: UI-217
    #[test]
    fn a_thread_summary_of_the_protocol_reads_as_the_tray_needs_it() {
        let thread: ThreadSummary = serde_json::from_value(json!({
            "id": "t1",
            "title": "fix it",
            "titleSource": "set",
            "workspaceId": "w",
            "process": { "state": "failed", "message": "boom" },
            "settled": true,
            "needsAttention": false,
            "provenance": { "createdBy": "user" },
            "createdAt": 1,
            "updatedAt": 2,
            "position": 0,
        }))
        .unwrap();
        assert_eq!(
            thread,
            ThreadSummary {
                updated_at: 2,
                ..super::tests::thread("t1", "fix it", "failed")
            }
        );
    }

    // spec: UI-217, UI-219
    #[test]
    fn the_status_counts_threads_like_the_left_column() {
        assert_eq!(
            TrayStatus::of(&[]).summary(),
            "0 threads · 0 running · 0 need you"
        );
        assert_eq!(TrayStatus::of(&[]).icon(), TrayIcon::Idle);
        assert_eq!(TrayStatus::of(&[]).quit_label(), "Quit daemon");

        let idle = thread("idle", "idle", "running");
        let stopped = thread("stopped", "stopped", "stopped");
        let starting = thread("starting", "starting", "starting");
        let archived = ThreadSummary {
            archived_at: Some(5),
            ..working("archived")
        };
        let status = TrayStatus::of(&[idle.clone(), stopped.clone(), archived.clone()]);
        assert_eq!(status.summary(), "2 threads · 0 running · 0 need you");
        assert_eq!(status.icon(), TrayIcon::Idle);

        let status = TrayStatus::of(&[idle.clone(), working("a"), starting, stopped.clone()]);
        assert_eq!(status.summary(), "4 threads · 2 running · 0 need you");
        assert_eq!(status.icon(), TrayIcon::Running);
        assert_eq!(status.quit_label(), "Quit daemon (stops 2 running threads)");

        // Waiting wins over working, the newest first; a waiting thread is not counted as running.
        let status = TrayStatus::of(&[
            idle,
            working("a"),
            waiting("old", "old one", 10),
            waiting("new", "new one", 20),
            ThreadSummary {
                archived_at: Some(1),
                ..waiting("gone", "archived", 30)
            },
        ]);
        assert_eq!(status.summary(), "4 threads · 1 running · 2 need you");
        assert_eq!(status.icon(), TrayIcon::NeedsYou);
        assert_eq!(
            status.need_you,
            [
                NeedsYou {
                    id: "new".into(),
                    title: "new one".into()
                },
                NeedsYou {
                    id: "old".into(),
                    title: "old one".into()
                }
            ]
        );
        assert_eq!(status.quit_label(), "Quit daemon (stops 3 running threads)");

        let one = TrayStatus::of(&[waiting("w", "w", 1)]);
        assert_eq!(one.summary(), "1 thread · 0 running · 1 needs you");
        assert_eq!(one.quit_label(), "Quit daemon (stops 1 running thread)");
    }

    fn labels(items: &[MenuItem]) -> Vec<String> {
        items
            .iter()
            .map(|item| {
                if item.separator {
                    "---".to_owned()
                } else if item.enabled {
                    item.label.clone()
                } else {
                    format!("({})", item.label)
                }
            })
            .collect()
    }

    // spec: UI-218, DMN-130
    #[test]
    fn the_menu_lists_the_actions_the_status_and_the_waiting_threads() {
        let mut ids = ThreadIds::default();
        let status = TrayStatus::of(&[working("a")]);
        let items = menu(&status, &mut ids);
        assert_eq!(
            labels(&items),
            [
                "New window",
                "Open in browser",
                "---",
                "(1 thread · 1 running · 0 need you)",
                "---",
                "Quit daemon (stops 1 running thread)"
            ]
        );
        let actions: Vec<_> = items
            .iter()
            .filter_map(|item| item.action.clone())
            .collect();
        assert_eq!(
            actions,
            [Action::NewWindow, Action::OpenInBrowser, Action::Quit]
        );

        let long = "x".repeat(70);
        let status = TrayStatus::of(&[
            waiting("t1", "fix_the_login", 2),
            waiting("t2", "", 1),
            waiting("t3", &long, 0),
        ]);
        let items = menu(&status, &mut ids);
        assert_eq!(
            labels(&items)[4..7],
            [
                "◆ fix__the__login".to_owned(),
                "◆ New thread".to_owned(),
                format!("◆ {}…", "x".repeat(60)),
            ]
        );
        let t2 = items
            .iter()
            .find(|item| item.action == Some(Action::OpenThread("t2".into())))
            .unwrap()
            .id;

        // A thread keeps its id while it waits; a new one gets a fresh id, never a former one's.
        let items = menu(
            &TrayStatus::of(&[waiting("t2", "", 1), waiting("t4", "four", 0)]),
            &mut ids,
        );
        let id_of = |thread: &str| {
            items
                .iter()
                .find(|item| item.action == Some(Action::OpenThread(thread.into())))
                .map(|item| item.id)
        };
        assert_eq!(id_of("t2"), Some(t2));
        assert!(id_of("t4").unwrap() > t2 + 1);
        let all: Vec<i32> = items.iter().map(|item| item.id).collect();
        let mut unique = all.clone();
        unique.sort_unstable();
        unique.dedup();
        assert_eq!(unique.len(), all.len());
    }

    // spec: UI-218
    #[test]
    fn a_window_command_names_the_data_directory_the_address_and_the_thread() {
        let strings = |line: Vec<OsString>| {
            line.into_iter()
                .map(|arg| arg.to_string_lossy().into_owned())
                .collect::<Vec<_>>()
        };
        let addr = "127.0.0.1:7421".parse().unwrap();
        assert_eq!(
            strings(window_command(std::path::Path::new("/d"), addr, None)),
            [
                "desktop",
                "--data-dir",
                "/d",
                "--",
                "--listen",
                "127.0.0.1:7421"
            ]
        );
        assert_eq!(
            strings(window_command(std::path::Path::new("/d"), addr, Some("t1"))),
            [
                "desktop",
                "--data-dir",
                "/d",
                "--thread",
                "t1",
                "--",
                "--listen",
                "127.0.0.1:7421"
            ]
        );
    }
}
