//! Desktop tests (M7, M11) of the real `omfp desktop` window on the TypeScript daemon (`OMFP_DAEMON_BIN`, set by `just
//! test-desktop` to the daemon's sources). On Linux under a virtual X server, never the user's display: they need
//! `xvfb-run`, and `just test-desktop` runs them one at a time (each `xvfb-run -a` picks a free display, which races
//! when two start at once). On macOS (TST-090) the window opens on the logged-in user's screen, from an SSH session
//! too, and closes itself once ready. Both need the release web bundle (`just build-web`).
#![cfg(feature = "desktop")]

use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Command, Output};

use rustix::process::{Pid, Signal, kill_process};

/// The web bundle built by `just build-web` (`ui/packages/app/dist`), or `OMFP_WEB_BUNDLE` (`just test-desktop` builds a
/// private one, which no other build can replace while the tests run).
fn web_bundle() -> PathBuf {
    std::env::var_os("OMFP_WEB_BUNDLE").map_or_else(
        || Path::new(env!("CARGO_MANIFEST_DIR")).join("../../ui/packages/app/dist"),
        PathBuf::from,
    )
}

/// `omfp desktop <args>` with `OMFP_SMOKE=<smoke>` and a temporary home.
fn desktop(home: &Path, smoke: &str, args: &[&str]) -> Output {
    desktop_with(home, &[("OMFP_SMOKE", smoke)], args)
}

/// `omfp desktop <args>` (under `xvfb-run` on Linux) with `env` and a temporary home; it must print
/// `OMFP_SMOKE_READY`.
fn desktop_with(home: &Path, env: &[(&str, &str)], args: &[&str]) -> Output {
    desktop_with_store(home, env, args, false)
}

/// `omfp desktop <args>` (under `xvfb-run` on Linux) with `env` and a temporary home.
fn desktop_command(home: &Path, env: &[(&str, &str)], args: &[&str]) -> Command {
    #[cfg(target_os = "linux")]
    let mut command = {
        // A wedged WebKit main loop cannot process the smoke deadline or close request.
        let mut command = Command::new("timeout");
        command
            .args([
                "--kill-after=5s",
                "90s",
                "xvfb-run",
                "-a",
                "-s",
                "-screen 0 1280x800x24",
            ])
            .arg(env!("CARGO_BIN_EXE_omfp"));
        command
    };
    #[cfg(target_os = "macos")]
    let mut command = Command::new(env!("CARGO_BIN_EXE_omfp"));
    command.arg("desktop").args(args);
    isolated(&mut command, home, env);
    command
}

/// `command` with `env` and the temporary `home`, never the user's display or session bus.
fn isolated(command: &mut Command, home: &Path, env: &[(&str, &str)]) {
    command
        // Never the user's session bus (the window reads the settings portal, the background daemon shows a tray
        // icon): a bus that does not exist unless the test passes its own.
        .env(
            "DBUS_SESSION_BUS_ADDRESS",
            format!("unix:path={}", home.join("no-bus").display()),
        )
        // Never the user's display.
        .env_remove("DISPLAY")
        .env_remove("WAYLAND_DISPLAY")
        .env("GDK_BACKEND", "x11")
        .envs(env.iter().copied())
        .env("HOME", home)
        .env_remove("XDG_DATA_HOME")
        .env_remove("XDG_CONFIG_HOME");
}

/// Keeps the store between launches when a test checks restoration.
fn desktop_with_store(
    home: &Path,
    env: &[(&str, &str)],
    args: &[&str],
    keep_store: bool,
) -> Output {
    #[cfg(target_os = "linux")]
    let _ = keep_store;
    let output = desktop_command(home, env, args).output().unwrap();
    #[cfg(target_os = "macos")]
    if !keep_store
        && let Some(data) = args
            .iter()
            .position(|arg| *arg == "--data-dir")
            .and_then(|at| args.get(at + 1))
    {
        forget_web_store(Path::new(data));
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        output.status.success() && stdout.contains("OMFP_SMOKE_READY"),
        "omfp desktop failed ({}):\n{stdout}\n{stderr}",
        output.status
    );
    output
}

/// Deletes the window's `WKWebsiteDataStore` of the data directory `data` (UI-250): `WebKit` keeps it outside the test's
/// temporary directory, whatever the window's `HOME`, in the user's
/// `~/Library/WebKit/dev.omfp.desktop/WebsiteDataStore/<the store id as a UUID>` (about 0.7 MB per window).
#[cfg(target_os = "macos")]
fn forget_web_store(data: &Path) {
    use std::fmt::Write as _;
    let (Ok(id), Some(home)) = (
        std::fs::read(data.join("webview/store-id")),
        std::env::var_os("HOME"),
    ) else {
        return;
    };
    let hex = id.iter().fold(String::new(), |mut hex, byte| {
        let _ = write!(hex, "{byte:02x}");
        hex
    });
    if hex.len() != 32 {
        return;
    }
    let uuid = format!(
        "{}-{}-{}-{}-{}",
        &hex[..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..]
    );
    let _ = std::fs::remove_dir_all(
        Path::new(&home)
            .join("Library/WebKit/dev.omfp.desktop/WebsiteDataStore")
            .join(uuid),
    );
}

#[cfg(target_os = "macos")]
struct RetainedWebStore(PathBuf);

#[cfg(target_os = "macos")]
impl Drop for RetainedWebStore {
    fn drop(&mut self) {
        forget_web_store(&self.0);
    }
}

// spec: TST-033, TST-090, DMN-004, UI-697
#[test]
fn the_desktop_window_renders_the_shell() {
    let dir = tempfile::tempdir().unwrap();
    let data = dir.path().join("data");
    let workspaces = dir.path().join("workspaces");
    let output = desktop(
        dir.path(),
        "1",
        &[
            "--data-dir",
            data.to_str().unwrap(),
            "--",
            "--web",
            web_bundle().to_str().unwrap(),
            "--home",
            workspaces.to_str().unwrap(),
        ],
    );
    // The smoke test's own daemon stopped with the window.
    assert!(TcpStream::connect(ready_addr(&data)).is_err());
    // UI-697: the keys go to the window's page from the start, no click needed.
    #[cfg(target_os = "linux")]
    assert_page_has_the_keys(&output);
}

/// UI-697: the window's page is its window's focus widget in the `OMFP_SMOKE_READY` state of `output`.
#[cfg(target_os = "linux")]
fn assert_page_has_the_keys(output: &Output) {
    let stdout = String::from_utf8_lossy(&output.stdout);
    let state: serde_json::Value = stdout
        .lines()
        .find_map(|line| line.strip_prefix("OMFP_SMOKE_READY "))
        .map(|json| serde_json::from_str(json).unwrap())
        .expect("the ready line");
    assert_eq!(state["pageFocus"], true, "{state}");
}

// spec: TST-090, UI-250, UI-251, UI-252, UI-253
#[cfg(target_os = "macos")]
#[test]
fn the_macos_window_has_webrtc_the_microphone_and_notifications() {
    let dir = tempfile::tempdir().unwrap();
    let data = dir.path().join("data");
    let workspaces = dir.path().join("workspaces");
    let output = desktop(
        dir.path(),
        "1",
        &[
            "--data-dir",
            data.to_str().unwrap(),
            "--",
            "--web",
            web_bundle().to_str().unwrap(),
            "--home",
            workspaces.to_str().unwrap(),
        ],
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    let state = stdout
        .lines()
        .find_map(|line| line.strip_prefix("OMFP_SMOKE_READY "))
        .expect("the ready line");
    let state: serde_json::Value = serde_json::from_str(state).unwrap();
    // WKWebView's WebRTC (live voice, UI-251), `getUserMedia` thanks to the embedded Info.plist, the window's
    // `Notification` (UI-252).
    assert_eq!(state["rtcPeerConnection"], "function", "{state}");
    assert_eq!(state["mediaDevices"], "object", "{state}");
    assert_eq!(state["notification"], "granted", "{state}");
    // UI-253: the page's color scheme is the system appearance's (`AppleInterfaceStyle` is set in Dark mode only).
    let dark = Command::new("/usr/bin/defaults")
        .args(["read", "-g", "AppleInterfaceStyle"])
        .output()
        .unwrap();
    let system = if String::from_utf8_lossy(&dark.stdout).trim() == "Dark" {
        "dark"
    } else {
        "light"
    };
    assert_eq!(state["scheme"], system, "{state}");
    // UI-250: the web storage of the data directory.
    let id = std::fs::read(data.join("webview/store-id")).unwrap();
    assert_eq!(id.len(), 16);
}

/// The address the daemon started for `data` printed in its `daemon.out` (`ws://<addr>/api/ws <token>`).
fn ready_addr(data: &Path) -> SocketAddr {
    let line = std::fs::read_to_string(data.join("daemon.out")).unwrap();
    let url = line.split(' ').next().unwrap();
    url.trim_start_matches("ws://")
        .trim_end_matches("/api/ws")
        .parse()
        .unwrap()
}

/// A daemon process, stopped with SIGTERM when the test ends (also when it fails).
struct Daemon(i32);

impl Drop for Daemon {
    fn drop(&mut self) {
        if let Some(pid) = Pid::from_raw(self.0) {
            let _ = kill_process(pid, Signal::TERM);
        }
    }
}

// spec: ARC-003, UI-004, UI-005, DMN-180, DMN-181, DMN-128
#[test]
fn a_second_window_reuses_the_background_daemon_that_outlives_the_first() {
    let dir = tempfile::tempdir().unwrap();
    let data = dir.path().join("data");
    let workspaces = dir.path().join("workspaces");
    let web = web_bundle();
    // A free port of its own: the default one may be the user's daemon.
    let port = std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    let listen = format!("127.0.0.1:{port}");
    let args = [
        "--data-dir",
        data.to_str().unwrap(),
        "--",
        "--web",
        web.to_str().unwrap(),
        "--home",
        workspaces.to_str().unwrap(),
        "--listen",
        &listen,
    ];

    let first = desktop(dir.path(), "local", &args);
    // The first window closed; its background daemon still runs (D-16).
    let stderr = String::from_utf8_lossy(&first.stderr);
    let pid: i32 = stderr
        .split("started the daemon (pid ")
        .nth(1)
        .and_then(|rest| rest.split(')').next())
        .and_then(|pid| pid.parse().ok())
        .unwrap_or_else(|| panic!("{stderr}"));
    let daemon = Daemon(pid);
    let addr = ready_addr(&data);
    assert_eq!(addr.to_string(), listen);
    assert!(
        TcpStream::connect(addr).is_ok(),
        "the daemon outlives the window"
    );
    // DMN-180, DMN-181: neither the log nor its directory are open to others.
    {
        use std::os::unix::fs::PermissionsExt as _;
        let mode =
            |path: &std::path::Path| std::fs::metadata(path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode(&data), 0o700);
        assert_eq!(mode(&data.join("daemon.log")), 0o600);
    }
    // DMN-128: on Linux the background daemon runs under `omfp daemon --tray`; this test has no session bus.
    #[cfg(target_os = "linux")]
    {
        let log = std::fs::read_to_string(data.join("daemon.log")).unwrap();
        assert!(
            log.contains("omfp daemon: no tray icon: no session bus"),
            "{log}"
        );
    }
    // UI-004: the URL a browser opens on the same daemon; with the token only on a terminal, not this pipe (DMN-181).
    let url = format!(
        "omfp desktop: http://{addr}/ (add #token=<token> from {})",
        data.join("token").display()
    );
    assert!(
        String::from_utf8_lossy(&first.stdout).contains(&url),
        "{url}"
    );

    let second = desktop(dir.path(), "local", &args);
    let stderr = String::from_utf8_lossy(&second.stderr);
    assert!(
        stderr.contains(&format!("found the daemon on {addr}")),
        "{stderr}"
    );
    assert!(!stderr.contains("started the daemon"), "{stderr}");
    assert!(String::from_utf8_lossy(&second.stdout).contains(&url));

    // The stop reaches the daemon itself (through the tray's omfp on Linux).
    drop(daemon);
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(20);
    while TcpStream::connect(addr).is_ok() {
        assert!(
            std::time::Instant::now() < deadline,
            "the daemon still listens"
        );
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
}

#[cfg(target_os = "linux")]
mod portal {
    use std::io::{BufRead as _, BufReader};
    use std::process::{Child, Command, Stdio};
    use std::sync::mpsc;

    use gio::glib::{self, variant::ToVariant as _};

    use super::{desktop_with, web_bundle};

    const PORTAL_PATH: &str = "/org/freedesktop/portal/desktop";
    const PORTAL_SETTINGS: &str = "org.freedesktop.portal.Settings";
    const PORTAL_XML: &str = r#"<node>
  <interface name="org.freedesktop.portal.Settings">
    <method name="ReadOne">
      <arg type="s" name="namespace" direction="in"/>
      <arg type="s" name="key" direction="in"/>
      <arg type="v" name="value" direction="out"/>
    </method>
    <signal name="SettingChanged">
      <arg type="s" name="namespace"/>
      <arg type="s" name="key"/>
      <arg type="v" name="value"/>
    </signal>
  </interface>
</node>"#;

    /// A private session bus (`dbus-daemon`, stopped on drop) holding a stub settings portal: it answers
    /// `org.freedesktop.appearance color-scheme` with `initial`, then, when `then` is given, announces that value with
    /// `SettingChanged` right after the answer, as a live switch on the desktop would.
    struct Portal {
        bus: Child,
        address: String,
    }

    impl Portal {
        fn start(initial: u32, then: Option<u32>) -> Self {
            let mut bus = Command::new("dbus-daemon")
                .arg(format!("--config-file={}", session_config().display()))
                .args(["--nofork", "--print-address=1"])
                .stdout(Stdio::piped())
                .spawn()
                .unwrap();
            let mut address = String::new();
            BufReader::new(bus.stdout.take().unwrap())
                .read_line(&mut address)
                .unwrap();
            let address = address.trim().to_owned();
            let (ready, registered) = mpsc::channel();
            let bus_address = address.clone();
            std::thread::spawn(move || {
                let context = glib::MainContext::new();
                context
                    .with_thread_default(|| {
                        let connection = gio::DBusConnection::for_address_sync(
                            &bus_address,
                            gio::DBusConnectionFlags::AUTHENTICATION_CLIENT
                                | gio::DBusConnectionFlags::MESSAGE_BUS_CONNECTION,
                            None,
                            None::<&gio::Cancellable>,
                        )
                        .unwrap();
                        let interface = gio::DBusNodeInfo::for_xml(PORTAL_XML)
                            .unwrap()
                            .lookup_interface(PORTAL_SETTINGS)
                            .unwrap();
                        let _registration = connection
                            .register_object(PORTAL_PATH, &interface)
                            .method_call(move |connection, _, _, _, _, parameters, invocation| {
                                let (namespace, key) =
                                    parameters.get::<(String, String)>().unwrap_or_default();
                                if namespace != "org.freedesktop.appearance"
                                    || key != "color-scheme"
                                {
                                    invocation.return_dbus_error(
                                        "org.freedesktop.portal.Error.NotFound",
                                        "no such setting",
                                    );
                                    return;
                                }
                                invocation
                                    .return_value(Some(&(initial.to_variant(),).to_variant()));
                                if let Some(then) = then {
                                    connection
                                        .emit_signal(
                                            None,
                                            PORTAL_PATH,
                                            PORTAL_SETTINGS,
                                            "SettingChanged",
                                            Some(&(namespace, key, then.to_variant()).to_variant()),
                                        )
                                        .unwrap();
                                }
                            })
                            .build()
                            .unwrap();
                        // Owned after the object is registered, so the window never sees the name without it.
                        connection
                            .call_sync(
                                Some("org.freedesktop.DBus"),
                                "/org/freedesktop/DBus",
                                "org.freedesktop.DBus",
                                "RequestName",
                                Some(&("org.freedesktop.portal.Desktop", 4u32).to_variant()),
                                None,
                                gio::DBusCallFlags::NONE,
                                -1,
                                None::<&gio::Cancellable>,
                            )
                            .unwrap();
                        ready.send(()).unwrap();
                        glib::MainLoop::new(Some(&context), false).run();
                    })
                    .unwrap();
            });
            registered.recv().unwrap();
            Self { bus, address }
        }
    }

    impl Drop for Portal {
        fn drop(&mut self) {
            let _ = self.bus.kill();
            let _ = self.bus.wait();
        }
    }

    /// The session bus configuration installed with the `dbus-daemon` on `PATH` (`../share/dbus-1/session.conf`):
    /// `--session` reads `/etc/dbus-1/session.conf`, which not every host has (GitHub's runner after the disk purge).
    fn session_config() -> std::path::PathBuf {
        let daemon = std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default())
            .map(|dir| dir.join("dbus-daemon"))
            .find(|path| path.is_file())
            .expect("dbus-daemon on PATH");
        let daemon = daemon.canonicalize().unwrap();
        daemon
            .parent()
            .unwrap()
            .parent()
            .unwrap()
            .join("share/dbus-1/session.conf")
    }

    /// The page's color scheme in a smoke window on `portal`'s session bus (`OMFP_SMOKE_SCHEME=<expected>` waits for it).
    fn scheme_on(portal: &Portal, expected: &str) -> String {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path().join("data");
        let workspaces = dir.path().join("workspaces");
        let web = web_bundle();
        let output = desktop_with(
            dir.path(),
            &[
                ("OMFP_SMOKE", "1"),
                ("OMFP_SMOKE_SCHEME", expected),
                ("DBUS_SESSION_BUS_ADDRESS", &portal.address),
            ],
            &[
                "--data-dir",
                data.to_str().unwrap(),
                "--",
                "--web",
                web.to_str().unwrap(),
                "--home",
                workspaces.to_str().unwrap(),
            ],
        );
        String::from_utf8_lossy(&output.stdout).into_owned()
    }

    // spec: UI-195
    #[test]
    fn the_window_takes_the_dark_color_scheme_of_the_settings_portal() {
        let portal = Portal::start(1, None);
        assert!(scheme_on(&portal, "dark").contains(r#""scheme":"dark""#));
    }

    // spec: UI-195
    #[test]
    fn the_window_follows_a_color_scheme_change_of_the_settings_portal() {
        // Dark at startup, then switched to light while the window is open.
        let portal = Portal::start(1, Some(2));
        assert!(scheme_on(&portal, "light").contains(r#""scheme":"light""#));
    }
}
