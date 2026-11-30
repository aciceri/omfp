//! The one process of a data directory's desktop windows (UI-225, D-16). The first `omfp desktop` of a data directory
//! holds `<data-dir>/webview/desktop.lock` and listens on `desktop.sock` beside it; every later one sends it the window
//! to open and waits there until that window closes. All windows then share one web storage: two processes on the same
//! `WebKit` storage would each keep the cookie jar in memory and write over each other's changes, so a site rotating
//! its sign-in cookies in two windows signs the user out.
//!
//! The exchange is JSON lines on the socket: the client's [`Request`], then the window process's [`Reply`]s —
//! `opened`, `ready` (the smoke check, TST-033), `closed` with the window's exit status, or `refused`. A client whose
//! connection ends before `opened` (the window process was exiting) claims again; the window process closes a window
//! whose client went away. The data directory is the user's alone (DMN-180), the socket too (`0600`): the request
//! carries the daemon's token. A data directory whose socket path would be too long for a Unix socket has it in the
//! user's runtime directory instead (`$XDG_RUNTIME_DIR`, else the temporary directory, per user on macOS), named after
//! a hash of the web storage directory's path.

use std::fs::{DirBuilder, File, OpenOptions, Permissions, TryLockError};
use std::io::{BufRead as _, BufReader, ErrorKind, Write as _};
use std::os::unix::ffi::OsStrExt as _;
use std::os::unix::fs::{DirBuilderExt as _, PermissionsExt as _};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use anyhow::{Context as _, bail};
use serde::{Deserialize, Serialize};

/// The lock file the window process holds while it lives.
const LOCK: &str = "desktop.lock";
/// The socket the window process listens on.
const SOCKET: &str = "desktop.sock";
/// The longest socket path used as is: `sockaddr_un` holds 108 bytes on Linux, 104 on macOS, the final NUL included.
const MAX_SOCKET_PATH: usize = 100;
/// The version of the exchange; a window process refuses a request of another one.
pub const PROTOCOL: u32 = 1;
/// How long a client waits between two claims while another process holds the lock without answering yet.
const RETRY: Duration = Duration::from_millis(50);
/// How long the window process waits for a client's request once it connected.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(5);

/// A window an `omfp desktop` asks the window process for.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Request {
    pub protocol: u32,
    /// The client's omfp version, said in the window process's log when it differs from its own.
    pub version: String,
    pub window: WindowSpec,
    /// The smoke check of the window (`OMFP_SMOKE`, TST-033), reported back as `ready`.
    pub smoke: Option<SmokeWait>,
}

/// What a window shows.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WindowSpec {
    /// The daemon's page with the token and what the window opens on in its fragment, or the start-failure page.
    pub url: String,
    /// The daemon the window's own new windows open on (UI-047, UI-282); none for the start-failure page.
    pub daemon: Option<DaemonPage>,
}

/// The daemon a window shows.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DaemonPage {
    /// Its base URL.
    pub base: String,
    pub token: Option<String>,
    /// Whether it runs on this machine (`local=1`).
    pub local: bool,
}

/// What the smoke check of a window waits for: `OMFP_SMOKE_SCHEME`, `OMFP_SMOKE_WAIT`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SmokeWait {
    pub scheme: Option<String>,
    pub wait: Option<String>,
}

/// The window process's answers to a [`Request`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "event", rename_all = "snake_case")]
pub enum Reply {
    /// The window is open in the process `pid`.
    Opened { pid: u32 },
    /// The smoke check found the window ready, in this state.
    Ready { state: String },
    /// The window closed; `code` is the client's exit status.
    Closed { code: i32 },
    /// No window opens, for this reason.
    Refused { reason: String },
}

/// The outcome of [`claim`].
#[derive(Debug)]
pub enum Claim {
    /// This process shows the data directory's windows.
    Primary(Primary),
    /// Another process opened the window.
    Forwarded(Forwarded),
}

/// Makes this process the one showing the windows of the web storage directory `dir`, or has the process that is
/// already showing them open `request`'s window. Gives up after `timeout` when another process holds the lock but
/// opens nothing.
pub fn claim(dir: &Path, request: &Request, timeout: Duration) -> anyhow::Result<Claim> {
    claim_with(dir, &runtime_dir(), request, timeout)
}

/// [`claim`] with the socket of a long `dir` in `runtime`.
fn claim_with(
    dir: &Path,
    runtime: &Path,
    request: &Request,
    timeout: Duration,
) -> anyhow::Result<Claim> {
    DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(dir)
        .with_context(|| format!("cannot create {}", dir.display()))?;
    // One socket per directory however it is named (relative, through a symbolic link).
    let dir = dir
        .canonicalize()
        .with_context(|| format!("cannot resolve {}", dir.display()))?;
    let deadline = Instant::now() + timeout;
    let path = dir.join(LOCK);
    let lock = OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(&path)
        .with_context(|| format!("cannot open {}", path.display()))?;
    let socket = socket_path(&dir, runtime);
    loop {
        match lock.try_lock() {
            Ok(()) => return Primary::listen(lock, socket).map(Claim::Primary),
            Err(TryLockError::WouldBlock) => {}
            Err(TryLockError::Error(error)) => {
                return Err(error).with_context(|| format!("cannot lock {}", path.display()));
            }
        }
        if let Some(forwarded) = Forwarded::send(&socket, request, deadline)? {
            return Ok(Claim::Forwarded(forwarded));
        }
        if Instant::now() >= deadline {
            bail!(
                "another omfp desktop holds {} but opens no window",
                path.display()
            );
        }
        std::thread::sleep(RETRY);
    }
}

/// Where the window process of the web storage directory `dir` (canonical) listens: `desktop.sock` in it, or, when
/// that path is too long for a Unix socket, `omfp-desktop-<hash of dir>.sock` in `runtime`.
fn socket_path(dir: &Path, runtime: &Path) -> PathBuf {
    let socket = dir.join(SOCKET);
    if socket.as_os_str().len() <= MAX_SOCKET_PATH {
        return socket;
    }
    // FNV-1a: the same in every process, unlike std's hashers.
    let hash = dir
        .as_os_str()
        .as_bytes()
        .iter()
        .fold(0xcbf2_9ce4_8422_2325_u64, |hash, byte| {
            (hash ^ u64::from(*byte)).wrapping_mul(0x0000_0100_0000_01b3)
        });
    runtime.join(format!("omfp-desktop-{hash:016x}.sock"))
}

/// The user's runtime directory: `$XDG_RUNTIME_DIR`, else the temporary directory (`$TMPDIR`, per user on macOS).
fn runtime_dir() -> PathBuf {
    std::env::var_os("XDG_RUNTIME_DIR")
        .filter(|dir| !dir.is_empty())
        .map_or_else(std::env::temp_dir, PathBuf::from)
}

/// The process showing the windows, before it listens.
#[derive(Debug)]
pub struct Primary {
    lock: File,
    listener: UnixListener,
    socket: PathBuf,
}

impl Primary {
    /// Listens on `socket` (left over by a process that ended without removing it, it is replaced).
    fn listen(lock: File, socket: PathBuf) -> anyhow::Result<Self> {
        match std::fs::remove_file(&socket) {
            Err(error) if error.kind() != ErrorKind::NotFound => {
                return Err(error).with_context(|| format!("cannot remove {}", socket.display()));
            }
            _ => {}
        }
        let listener = UnixListener::bind(&socket)
            .with_context(|| format!("cannot listen on {}", socket.display()))?;
        std::fs::set_permissions(&socket, Permissions::from_mode(0o600))?;
        Ok(Self {
            lock,
            listener,
            socket,
        })
    }

    /// Hands every request of a client to `open`, from a thread of its own, until the process ends; a request of
    /// another [`PROTOCOL`] is refused. Dropping the returned guard stops taking clients and releases the lock.
    pub fn serve(self, open: impl Fn(Request, Client) + Send + Sync + 'static) -> Listening {
        let Self {
            lock,
            listener,
            socket,
        } = self;
        let open = std::sync::Arc::new(open);
        std::thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let open = std::sync::Arc::clone(&open);
                std::thread::spawn(move || {
                    if let Some((request, client)) = Client::read(stream) {
                        open(request, client);
                    }
                });
            }
        });
        Listening {
            _lock: lock,
            socket,
        }
    }
}

/// The window process taking clients: dropped once it shows no window, so a new `omfp desktop` takes its place.
#[derive(Debug)]
pub struct Listening {
    /// Released when dropped, after the socket is gone.
    _lock: File,
    socket: PathBuf,
}

impl Drop for Listening {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.socket);
    }
}

/// A client of the window process: the `omfp desktop` waiting for its window.
#[derive(Debug)]
pub struct Client {
    stream: UnixStream,
}

impl Client {
    /// Reads the client's request; a request of another [`PROTOCOL`] is refused.
    fn read(stream: UnixStream) -> Option<(Request, Self)> {
        stream.set_read_timeout(Some(REQUEST_TIMEOUT)).ok()?;
        let mut line = String::new();
        BufReader::new(&stream).read_line(&mut line).ok()?;
        stream.set_read_timeout(None).ok()?;
        let client = Self { stream };
        match serde_json::from_str::<Request>(&line) {
            Ok(request) if request.protocol == PROTOCOL => Some((request, client)),
            Ok(request) => {
                client.send(&Reply::Refused {
                    reason: format!(
                        "the omfp desktop process showing this data directory's windows (pid {}, omfp {}) speaks \
                         protocol {PROTOCOL}, not {}: close its windows first",
                        std::process::id(),
                        env!("CARGO_PKG_VERSION"),
                        request.protocol
                    ),
                });
                None
            }
            Err(error) => {
                client.send(&Reply::Refused {
                    reason: format!("not a window request: {error}"),
                });
                None
            }
        }
    }

    /// Sends `reply`; `false` once the client is gone.
    pub fn send(&self, reply: &Reply) -> bool {
        let Ok(mut line) = serde_json::to_string(reply) else {
            return false;
        };
        line.push('\n');
        (&self.stream).write_all(line.as_bytes()).is_ok()
    }

    /// Calls `gone` from a thread of its own once the client's end of the connection closes: the client stopped (or
    /// read `closed` and exited).
    pub fn on_gone(&self, gone: impl FnOnce() + Send + 'static) {
        let Ok(stream) = self.stream.try_clone() else {
            gone();
            return;
        };
        std::thread::spawn(move || {
            // A client sends nothing after its request: any read ends with its end of the connection.
            let mut rest = String::new();
            let _ = BufReader::new(stream).read_line(&mut rest);
            gone();
        });
    }
}

/// A window another process opened for this one.
#[derive(Debug)]
pub struct Forwarded {
    pid: u32,
    replies: BufReader<UnixStream>,
}

impl Forwarded {
    /// Sends `request` to the process listening on `socket` and waits until `deadline` for its window to open; `None`
    /// when nothing listens or the process went away before opening it.
    fn send(socket: &Path, request: &Request, deadline: Instant) -> anyhow::Result<Option<Self>> {
        let Ok(mut stream) = UnixStream::connect(socket) else {
            return Ok(None);
        };
        let mut line = serde_json::to_string(request)?;
        line.push('\n');
        if stream.write_all(line.as_bytes()).is_err() {
            return Ok(None);
        }
        let wait = deadline
            .saturating_duration_since(Instant::now())
            .max(RETRY);
        stream.set_read_timeout(Some(wait))?;
        let mut replies = BufReader::new(stream);
        match next(&mut replies) {
            Ok(Some(Reply::Opened { pid })) => {
                replies.get_ref().set_read_timeout(None)?;
                Ok(Some(Self { pid, replies }))
            }
            Ok(Some(Reply::Refused { reason })) => bail!("{reason}"),
            Ok(Some(reply)) => bail!("the window process answered {reply:?} before opening"),
            Err(error) if matches!(error.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => {
                bail!(
                    "the omfp desktop process listening on {} opened no window",
                    socket.display()
                )
            }
            // The window process went away before opening it.
            Ok(None) | Err(_) => Ok(None),
        }
    }

    /// The process showing the window.
    #[must_use]
    pub fn pid(&self) -> u32 {
        self.pid
    }

    /// Waits until the window closes, calling `ready` with each state its smoke check reports; returns the window's
    /// exit status.
    pub fn wait(mut self, mut ready: impl FnMut(&str)) -> anyhow::Result<i32> {
        loop {
            match next(&mut self.replies)? {
                Some(Reply::Ready { state }) => ready(&state),
                Some(Reply::Closed { code }) => return Ok(code),
                Some(reply) => bail!("the window process answered {reply:?} after opening"),
                None => bail!(
                    "the omfp desktop process showing the window (pid {}) ended",
                    self.pid
                ),
            }
        }
    }
}

/// The next reply; `None` at the end of the connection.
fn next(replies: &mut BufReader<UnixStream>) -> std::io::Result<Option<Reply>> {
    let mut line = String::new();
    if replies.read_line(&mut line)? == 0 {
        return Ok(None);
    }
    serde_json::from_str(&line)
        .map(Some)
        .map_err(|error| std::io::Error::new(ErrorKind::InvalidData, error))
}

#[cfg(test)]
mod tests {
    use std::sync::mpsc;

    use super::*;

    const WAIT: Duration = Duration::from_secs(10);

    fn request(url: &str) -> Request {
        Request {
            protocol: PROTOCOL,
            version: "0.0.0".to_owned(),
            window: WindowSpec {
                url: url.to_owned(),
                daemon: Some(DaemonPage {
                    base: "http://127.0.0.1:7420/".to_owned(),
                    token: Some("t".to_owned()),
                    local: true,
                }),
            },
            smoke: None,
        }
    }

    /// [`claim`] with a runtime directory that must not be needed: the tests' directories are short.
    fn claim(dir: &Path, request: &Request, timeout: Duration) -> anyhow::Result<Claim> {
        claim_with(dir, Path::new("/nonexistent-runtime"), request, timeout)
    }

    fn primary(dir: &Path) -> Primary {
        match claim(dir, &request("http://first/"), WAIT).unwrap() {
            Claim::Primary(primary) => primary,
            Claim::Forwarded(_) => panic!("the first claim forwarded"),
        }
    }

    // spec: UI-225
    #[test]
    fn a_second_claim_has_the_first_process_open_its_window_and_waits_until_it_closes() {
        let dir = tempfile::tempdir().unwrap();
        let webview = dir.path().join("data/webview");
        let (clients, requests) = mpsc::channel();
        let _listening = primary(&webview).serve(move |request, client| {
            let _ = clients.send((request, client));
        });
        let second = std::thread::spawn({
            let webview = webview.clone();
            move || {
                let Claim::Forwarded(forwarded) =
                    claim(&webview, &request("http://second/"), WAIT).unwrap()
                else {
                    panic!("the second claim did not forward");
                };
                assert_eq!(forwarded.pid(), 42);
                let mut states = Vec::new();
                let code = forwarded
                    .wait(|state| states.push(state.to_owned()))
                    .unwrap();
                (states, code)
            }
        });
        let (got, client) = requests.recv_timeout(WAIT).unwrap();
        assert_eq!(got, request("http://second/"));
        for reply in [
            Reply::Opened { pid: 42 },
            Reply::Ready {
                state: "{}".to_owned(),
            },
            Reply::Closed { code: 3 },
        ] {
            assert!(client.send(&reply));
        }
        assert_eq!(second.join().unwrap(), (vec!["{}".to_owned()], 3));
        // The web storage directory and its socket are the user's alone.
        let mode = |path: &Path| std::fs::metadata(path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode(&webview), 0o700);
        assert_eq!(mode(&webview.join(SOCKET)), 0o600);
    }

    // spec: UI-225
    #[test]
    fn the_socket_of_a_process_that_ended_is_replaced() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join(SOCKET), "left over").unwrap();
        let listening = primary(dir.path()).serve(|_, _| {});
        drop(listening);
        // Gone with the window process, which released the lock: the next one claims it.
        assert!(!dir.path().join(SOCKET).exists());
        assert!(matches!(
            claim(dir.path(), &request("http://next/"), WAIT).unwrap(),
            Claim::Primary(_)
        ));
    }

    // spec: UI-225
    #[test]
    fn a_client_of_a_window_process_that_exits_without_opening_takes_its_place() {
        let dir = tempfile::tempdir().unwrap();
        let (asked, asks) = mpsc::channel();
        // The window process is exiting: it drops every client unanswered.
        let listening = primary(dir.path()).serve(move |_, client| {
            drop(client);
            let _ = asked.send(());
        });
        let second = std::thread::spawn({
            let dir = dir.path().to_path_buf();
            move || claim(&dir, &request("http://second/"), WAIT).unwrap()
        });
        asks.recv_timeout(WAIT).unwrap();
        drop(listening);
        assert!(matches!(second.join().unwrap(), Claim::Primary(_)));
    }

    // spec: UI-225
    #[test]
    fn the_window_process_hears_when_a_client_stops() {
        let dir = tempfile::tempdir().unwrap();
        let (clients, requests) = mpsc::channel();
        let _listening = primary(dir.path()).serve(move |_, client| {
            let _ = clients.send(client);
        });
        let second = std::thread::spawn({
            let dir = dir.path().to_path_buf();
            move || claim(&dir, &request("http://second/"), WAIT).unwrap()
        });
        let client = requests.recv_timeout(WAIT).unwrap();
        let (gone, stopped) = mpsc::channel();
        client.on_gone(move || {
            let _ = gone.send(());
        });
        assert!(client.send(&Reply::Opened { pid: 1 }));
        // The client stops (Ctrl-C) while its window is open.
        drop(second.join().unwrap());
        stopped.recv_timeout(WAIT).unwrap();
    }

    // spec: UI-225
    #[test]
    fn a_request_of_another_protocol_is_refused_with_the_reason() {
        let dir = tempfile::tempdir().unwrap();
        let _listening = primary(dir.path()).serve(|_, _| panic!("refused requests open nothing"));
        let mut newer = request("http://newer/");
        newer.protocol = PROTOCOL + 1;
        let error = claim(dir.path(), &newer, WAIT).unwrap_err().to_string();
        assert!(error.contains("close its windows first"), "{error}");
    }

    // spec: UI-225
    #[test]
    fn a_data_directory_too_deep_for_a_unix_socket_has_its_socket_in_the_runtime_directory() {
        let dir = tempfile::tempdir().unwrap();
        let runtime = tempfile::tempdir().unwrap();
        let webview = dir.path().join("d".repeat(120)).join("webview");
        let Claim::Primary(primary) =
            claim_with(&webview, runtime.path(), &request("http://first/"), WAIT).unwrap()
        else {
            panic!("the first claim forwarded");
        };
        let (clients, requests) = mpsc::channel();
        let _listening = primary.serve(move |_, client| {
            let _ = clients.send(client);
        });
        let second = std::thread::spawn({
            let (webview, runtime) = (webview.clone(), runtime.path().to_path_buf());
            move || claim_with(&webview, &runtime, &request("http://second/"), WAIT).unwrap()
        });
        let client = requests.recv_timeout(WAIT).unwrap();
        assert!(client.send(&Reply::Opened { pid: 7 }));
        let Claim::Forwarded(forwarded) = second.join().unwrap() else {
            panic!("the second claim did not forward");
        };
        assert_eq!(forwarded.pid(), 7);
        let sockets: Vec<String> = std::fs::read_dir(runtime.path())
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(sockets.len(), 1, "{sockets:?}");
        assert!(sockets[0].starts_with("omfp-desktop-"), "{sockets:?}");
        assert!(!webview.join(SOCKET).exists());
    }
}
