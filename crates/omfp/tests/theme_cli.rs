//! Integration tests of `omfp theme set` (UI-091): the real binary against the TypeScript daemon (`OMFP_DAEMON_BIN`,
//! set by `just test-desktop` to the daemon's sources) started with `omfp daemon` on port 0 with temporary data, home
//! and config folders.

use std::io::{BufRead as _, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Output, Stdio};

use omfp::remote::{Connection, Target};
use rustix::process::{Pid, Signal, kill_process};
use serde_json::{Value, json};
use tempfile::TempDir;

const CSS: &str = ":root { --omfp-primary: #6750a4; }\n";

/// `omfp daemon` on a random port of loopback, with its folders in a temporary directory; stopped on drop.
struct TestDaemon {
    child: Child,
    target: Target,
    dir: TempDir,
}

impl TestDaemon {
    fn start() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let mut child = Command::new(env!("CARGO_BIN_EXE_omfp"))
            .arg("daemon")
            .arg("--data")
            .arg(dir.path().join("data"))
            .arg("--home")
            .arg(dir.path().join("workspaces"))
            .arg("--config")
            .arg(dir.path().join("config"))
            .args(["--listen", "127.0.0.1:0"])
            .env("HOME", dir.path())
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let mut line = String::new();
        BufReader::new(child.stdout.take().unwrap())
            .read_line(&mut line)
            .unwrap();
        let (addr, token) = omfp::daemon::parse_ready(&line)
            .unwrap_or_else(|| panic!("the daemon printed {line:?}"));
        Self {
            child,
            target: Target {
                url: format!("ws://{addr}/api/ws"),
                token,
            },
            dir,
        }
    }

    fn data_dir(&self) -> PathBuf {
        self.dir.path().join("data")
    }

    /// `http://<host>:<port>`.
    fn http(&self) -> String {
        self.target
            .url
            .replace("ws://", "http://")
            .replace("/api/ws", "")
    }

    fn theme(&self) -> Value {
        let mut connection = Connection::open(&self.target).unwrap();
        connection.call("theme.get", &json!({})).unwrap()
    }
}

impl Drop for TestDaemon {
    fn drop(&mut self) {
        if let Some(pid) = Pid::from_raw(i32::try_from(self.child.id()).unwrap()) {
            let _ = kill_process(pid, Signal::TERM);
        }
        let _ = self.child.wait();
    }
}

fn theme_file(dir: &Path) -> PathBuf {
    let file = dir.join("theme.css");
    std::fs::write(&file, CSS).unwrap();
    file
}

fn omfp(args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_omfp"))
        .args(args)
        .output()
        .unwrap()
}

fn stderr(output: &Output) -> String {
    String::from_utf8_lossy(&output.stderr).into_owned()
}

// spec: UI-091
#[test]
fn theme_set_talks_to_the_daemon_given_by_url_and_token() {
    let daemon = TestDaemon::start();
    let scratch = tempfile::tempdir().unwrap();
    let file = theme_file(scratch.path());

    let output = omfp(&[
        "theme",
        "set",
        file.to_str().unwrap(),
        "--daemon",
        &daemon.http(),
        "--token",
        &daemon.target.token,
        // No token here: --token is all it needs.
        "--data-dir",
        scratch.path().to_str().unwrap(),
    ]);

    assert!(output.status.success(), "stderr: {}", stderr(&output));
    assert_eq!(daemon.theme(), json!({ "css": CSS }));
    // The daemon keeps it in its config folder (DMN-1073).
    assert_eq!(
        std::fs::read_to_string(daemon.dir.path().join("config/theme.css")).unwrap(),
        CSS
    );
}

// spec: UI-091
#[test]
fn theme_set_reads_the_token_of_the_data_directory() {
    let daemon = TestDaemon::start();
    let scratch = tempfile::tempdir().unwrap();
    let file = theme_file(scratch.path());

    let output = omfp(&[
        "theme",
        "set",
        file.to_str().unwrap(),
        "--daemon",
        &daemon.target.url,
        "--data-dir",
        daemon.data_dir().to_str().unwrap(),
    ]);

    assert!(output.status.success(), "stderr: {}", stderr(&output));
    assert_eq!(
        String::from_utf8_lossy(&output.stdout).trim(),
        format!("theme set from {} on {}", file.display(), daemon.target.url)
    );
    assert_eq!(daemon.theme(), json!({ "css": CSS }));
}

// spec: UI-091
#[test]
fn theme_set_reports_a_wrong_token_and_changes_nothing() {
    let daemon = TestDaemon::start();
    let scratch = tempfile::tempdir().unwrap();
    let file = theme_file(scratch.path());

    let output = omfp(&[
        "theme",
        "set",
        file.to_str().unwrap(),
        "--daemon",
        &daemon.target.url,
        "--token",
        "not-the-token",
    ]);

    assert!(!output.status.success());
    let message = stderr(&output);
    assert!(
        message.starts_with("omfp theme: system.hello failed:")
            && message.contains("(unauthorized)"),
        "{message}"
    );
    assert_eq!(daemon.theme(), json!({ "css": null }));
}

// spec: UI-091
#[test]
fn theme_set_without_a_daemon_or_a_file_says_so() {
    let scratch = tempfile::tempdir().unwrap();
    let file = theme_file(scratch.path());
    let free = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", free.local_addr().unwrap());
    drop(free);

    let output = omfp(&[
        "theme",
        "set",
        file.to_str().unwrap(),
        "--daemon",
        &url,
        "--token",
        "t0k",
    ]);
    assert!(!output.status.success());
    assert!(
        stderr(&output).contains("cannot connect to the daemon at ws://"),
        "{}",
        stderr(&output)
    );

    let missing = scratch.path().join("missing.css");
    let output = omfp(&[
        "theme",
        "set",
        missing.to_str().unwrap(),
        "--daemon",
        &url,
        "--token",
        "t0k",
    ]);
    assert!(!output.status.success());
    assert!(
        stderr(&output).contains("cannot read"),
        "{}",
        stderr(&output)
    );
}
