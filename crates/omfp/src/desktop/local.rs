//! Finding or starting the local daemon of a data directory (ARC-003, D-16, D-36): the TypeScript daemon listening on
//! the address its command line names (`--listen`, else 127.0.0.1:7414) is reused when it answers there as an omfp
//! daemon; else one is started detached in the background, and its address and token are read from the line it prints
//! once it listens. The smoke test's daemon (TST-033) is a child instead, on a random port, stopped with the window.

use std::ffi::OsString;
use std::io::{Read as _, Write as _};
use std::net::{SocketAddr, TcpStream};
use std::os::unix::fs::{DirBuilderExt as _, OpenOptionsExt as _};
use std::os::unix::process::CommandExt as _;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use anyhow::{Context as _, bail};

use super::Env;
use crate::daemon::{self, DEFAULT_LISTEN};

/// How long a started daemon gets to print the line saying it listens.
const START_DEADLINE: Duration = Duration::from_secs(60);
/// How often a starting daemon's stdout is read.
const POLL: Duration = Duration::from_millis(25);
/// How long the probe of a running daemon waits for its answer.
const PROBE_TIMEOUT: Duration = Duration::from_secs(2);

/// How to find or start the daemon of the data directory (ARC-003).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocalDaemon {
    /// Absolute data directory.
    pub data_dir: PathBuf,
    /// The address the daemon listens on: `--listen` after `--`, else [`DEFAULT_LISTEN`].
    pub listen: SocketAddr,
    /// `--listen` was passed after `--`: never replaced.
    pub explicit_listen: bool,
    /// Arguments for the daemon after its `--data`.
    pub daemon_args: Vec<OsString>,
    /// The daemon's program ([`daemon::current_program`]).
    pub program: PathBuf,
}

/// A daemon this process started: its address and token, read from the line it printed.
#[derive(Debug)]
pub struct Started {
    pub addr: SocketAddr,
    pub token: String,
}

impl LocalDaemon {
    /// The plan for `omfp desktop --data-dir <data_dir> -- <daemon_args>`.
    pub fn plan(
        data_dir: &Option<PathBuf>,
        daemon_args: &[String],
        env: &Env,
        program: PathBuf,
    ) -> anyhow::Result<Self> {
        if daemon_args
            .iter()
            .any(|arg| arg == "--data" || arg.starts_with("--data="))
        {
            bail!("daemon arguments after `--`: pass the data directory as --data-dir before `--`");
        }
        let data_dir = data_dir
            .clone()
            .or_else(|| daemon::default_data_dir(env.home.as_deref()))
            .context("cannot determine the data directory: pass --data-dir, or set HOME")?;
        let mut listen = None;
        let mut args = daemon_args.iter();
        while let Some(arg) = args.next() {
            let value = match arg.strip_prefix("--listen") {
                Some("") => args
                    .next()
                    .map(String::as_str)
                    .context("daemon arguments after `--`: --listen needs host:port")?,
                Some(rest) if rest.starts_with('=') => &rest[1..],
                _ => continue,
            };
            listen = Some(daemon::parse_address(value).context("daemon arguments after `--`")?);
        }
        Ok(Self {
            data_dir: std::path::absolute(data_dir)?,
            listen: listen.unwrap_or(DEFAULT_LISTEN),
            explicit_listen: listen.is_some(),
            daemon_args: daemon_args.iter().map(OsString::from).collect(),
            program,
        })
    }

    /// The daemon's command line: its data directory, `--listen <listen>` unless one was passed, then the arguments
    /// after `--`.
    #[must_use]
    pub fn command_line(&self, listen: Option<SocketAddr>) -> Vec<OsString> {
        let mut line = vec![
            OsString::from("--data"),
            self.data_dir.clone().into_os_string(),
        ];
        if let Some(listen) = listen.filter(|_| !self.explicit_listen) {
            line.extend(["--listen".into(), listen.to_string().into()]);
        }
        line.extend(self.daemon_args.iter().cloned());
        line
    }

    /// The running daemon's address, or the one started in the background when none answers on [`Self::listen`],
    /// with its token then.
    pub fn find_or_start(&self) -> anyhow::Result<(SocketAddr, Option<String>)> {
        let addr = daemon::reachable(self.listen);
        if addr.port() != 0 && answers(addr) {
            note!("omfp desktop: found the daemon on {addr}");
            return Ok((addr, None));
        }
        let started = self.start()?;
        Ok((started.addr, Some(started.token)))
    }

    /// The smoke test's daemon (TST-033): a child of this process, on a random port of [`Self::listen`]'s interface
    /// unless `--listen` was passed, which the caller stops with the window.
    pub fn start_child(&self) -> anyhow::Result<(Child, Started)> {
        let mut child = self.spawn(Some(SocketAddr::new(self.listen.ip(), 0)), false)?;
        match self.wait_ready(&mut child) {
            Ok(started) => Ok((child, started)),
            Err(error) => {
                let _ = child.kill();
                let _ = child.wait();
                Err(error)
            }
        }
    }

    /// Starts the daemon detached (D-16): its own process group, stdin `/dev/null`, stdout in `daemon.out` and stderr
    /// appended to `daemon.log` of the data directory, reaped by a thread of this process while it lives.
    fn start(&self) -> anyhow::Result<Started> {
        let mut child = self.spawn(None, true)?;
        note!(
            "omfp desktop: started the daemon (pid {}), log in {}",
            child.id(),
            daemon::log_file(&self.data_dir).display()
        );
        let started = self.wait_ready(&mut child);
        std::thread::spawn(move || child.wait());
        started
    }

    fn spawn(&self, listen: Option<SocketAddr>, detached: bool) -> anyhow::Result<Child> {
        std::fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(&self.data_dir)
            .with_context(|| format!("cannot create {}", self.data_dir.display()))?;
        let open = |path: &Path, append: bool| {
            std::fs::OpenOptions::new()
                .create(true)
                .write(true)
                .append(append)
                .truncate(!append)
                .mode(0o600)
                .open(path)
                .with_context(|| format!("cannot open {}", path.display()))
        };
        let out = open(&daemon::ready_file(&self.data_dir), false)?;
        let log = open(&daemon::log_file(&self.data_dir), true)?;
        let mut command = Command::new(&self.program);
        command
            .args(self.command_line(listen))
            .stdin(Stdio::null())
            .stdout(out)
            .stderr(log);
        if detached {
            command.process_group(0);
        }
        command
            .spawn()
            .with_context(|| format!("cannot start the daemon {}", self.program.display()))
    }

    /// Waits until the started daemon prints its line, or fails when it exits first or takes too long.
    fn wait_ready(&self, child: &mut Child) -> anyhow::Result<Started> {
        let deadline = Instant::now() + START_DEADLINE;
        let ready = daemon::ready_file(&self.data_dir);
        let log = daemon::log_file(&self.data_dir);
        loop {
            let text = std::fs::read_to_string(&ready).unwrap_or_default();
            if let Some(line) = text.lines().next().filter(|_| text.contains('\n')) {
                let (addr, token) = daemon::parse_ready(line).with_context(|| {
                    format!("the daemon printed {line:?}, see {}", log.display())
                })?;
                return Ok(Started {
                    addr: daemon::reachable(addr),
                    token,
                });
            }
            if let Some(status) = child.try_wait()? {
                bail!("the daemon exited ({status}), see {}", log.display());
            }
            if Instant::now() > deadline {
                bail!(
                    "the daemon did not start in {} s, see {}",
                    START_DEADLINE.as_secs(),
                    log.display()
                );
            }
            std::thread::sleep(POLL);
        }
    }
}

/// Whether an omfp daemon answers on `addr`: its `/theme.css` (every omfp daemon serves one, empty without a theme)
/// answers 200.
fn answers(addr: SocketAddr) -> bool {
    let probe = || -> std::io::Result<bool> {
        let mut stream = TcpStream::connect_timeout(&addr, PROBE_TIMEOUT)?;
        stream.set_read_timeout(Some(PROBE_TIMEOUT))?;
        stream.set_write_timeout(Some(PROBE_TIMEOUT))?;
        write!(
            stream,
            "GET /theme.css HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\n\r\n"
        )?;
        let mut head = [0; 12];
        stream.read_exact(&mut head)?;
        Ok(head.starts_with(b"HTTP/1.1 200") || head.starts_with(b"HTTP/1.0 200"))
    };
    probe().unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use std::net::TcpListener;

    use super::*;

    fn plan(data_dir: Option<&str>, args: &[&str]) -> anyhow::Result<LocalDaemon> {
        let env = Env {
            home: Some("/home/u".into()),
        };
        let args: Vec<String> = args.iter().map(|arg| (*arg).to_owned()).collect();
        LocalDaemon::plan(
            &data_dir.map(PathBuf::from),
            &args,
            &env,
            "omfp-daemon".into(),
        )
    }

    fn strings(line: &[OsString]) -> Vec<String> {
        line.iter()
            .map(|arg| arg.to_string_lossy().into_owned())
            .collect()
    }

    // spec: ARC-003
    #[test]
    fn the_daemon_gets_the_data_directory_and_the_arguments_after_the_separator() {
        let default = plan(None, &[]).unwrap();
        assert_eq!(
            default.data_dir,
            PathBuf::from("/home/u/.local/share/omfp-next")
        );
        assert_eq!(default.listen, DEFAULT_LISTEN);
        assert!(!default.explicit_listen);
        assert_eq!(
            strings(&default.command_line(Some("127.0.0.1:0".parse().unwrap()))),
            [
                "--data",
                "/home/u/.local/share/omfp-next",
                "--listen",
                "127.0.0.1:0"
            ]
        );

        let given = plan(Some("/d"), &["--web", "/web", "--listen=127.0.0.1:7500"]).unwrap();
        assert_eq!(given.listen, "127.0.0.1:7500".parse().unwrap());
        assert!(given.explicit_listen);
        // An explicit --listen is never replaced.
        assert_eq!(
            strings(&given.command_line(Some("127.0.0.1:0".parse().unwrap()))),
            ["--data", "/d", "--web", "/web", "--listen=127.0.0.1:7500"]
        );
        assert_eq!(
            plan(Some("/d"), &["--listen", "[::1]:7600"])
                .unwrap()
                .listen,
            "[::1]:7600".parse().unwrap()
        );

        assert!(plan(Some("/d"), &["--data", "/e"]).is_err());
        assert!(plan(Some("/d"), &["--listen"]).is_err());
        assert!(plan(Some("/d"), &["--listen", "nowhere"]).is_err());
    }

    // spec: ARC-003
    #[test]
    fn a_daemon_is_found_only_where_an_omfp_daemon_answers() {
        let free = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = free.local_addr().unwrap();
        drop(free);
        assert!(!answers(addr));

        let serve = |status: &'static str| {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let addr = listener.local_addr().unwrap();
            std::thread::spawn(move || {
                let (mut stream, _) = listener.accept().unwrap();
                // Read the whole request first: closing a socket with unread bytes resets the connection, and the
                // client may then lose the answer.
                let mut request = Vec::new();
                let mut byte = [0; 1];
                while !request.ends_with(b"\r\n\r\n") && stream.read(&mut byte).unwrap_or(0) == 1 {
                    request.push(byte[0]);
                }
                let _ = write!(stream, "HTTP/1.1 {status}\r\ncontent-length: 0\r\n\r\n");
                let _ = stream.shutdown(std::net::Shutdown::Write);
            });
            addr
        };
        assert!(answers(serve("200 OK")));
        assert!(!answers(serve("404 Not Found")));
    }

    // spec: ARC-003, UI-1004
    #[test]
    fn a_started_daemon_is_read_from_its_line_and_one_that_exits_fails_with_its_log() {
        let dir = tempfile::tempdir().unwrap();
        let script = |name: &str, body: &str| {
            let path = dir.path().join(name);
            std::fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
            std::fs::set_permissions(&path, std::os::unix::fs::PermissionsExt::from_mode(0o755))
                .unwrap();
            path
        };
        let data = dir.path().join("data");
        let mut daemon = plan(Some(data.to_str().unwrap()), &[]).unwrap();

        daemon.program = script(
            "ready",
            r#"echo "ws://127.0.0.1:7999/api/ws t0k $1" >&2; echo "ws://127.0.0.1:7999/api/ws t0k"; sleep 30"#,
        );
        let (mut child, started) = daemon.start_child().unwrap();
        assert_eq!(started.addr, "127.0.0.1:7999".parse().unwrap());
        assert_eq!(started.token, "t0k");
        child.kill().unwrap();
        child.wait().unwrap();
        let log = std::fs::read_to_string(daemon::log_file(&data)).unwrap();
        assert!(log.contains("t0k --data"), "{log}");

        daemon.program = script("fails", "echo 'cannot listen' >&2; exit 3");
        let error = daemon.start_child().unwrap_err().to_string();
        assert!(
            error.contains("exited") && error.contains("daemon.log"),
            "{error}"
        );
    }
}
