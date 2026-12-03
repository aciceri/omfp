//! The system's browser (UI-218, DMN-182): a link the window does not follow opens there, through the desktop portal's
//! `OpenURI` (else `xdg-open`) on Linux, `open` on macOS.

use std::os::unix::process::CommandExt as _;
use std::process::{Command, Stdio};

/// Opens `url` in the system's browser.
pub fn open_in_browser(url: &str) {
    #[cfg(target_os = "linux")]
    match gio::bus_get_sync(gio::BusType::Session, None::<&gio::Cancellable>) {
        Ok(connection) => open_uri(&connection, url.to_owned(), "omfp desktop"),
        Err(_) => spawn_detached(
            Command::new("xdg-open").arg(url),
            "xdg-open",
            "omfp desktop",
        ),
    }
    #[cfg(target_os = "macos")]
    spawn_detached(
        Command::new("/usr/bin/open").arg(url),
        "open",
        "omfp desktop",
    );
}

/// The desktop portal's `OpenURI` on `connection`, else `xdg-open` when the portal refuses; `from` names the command
/// in diagnostics.
#[cfg(target_os = "linux")]
pub(crate) fn open_uri(connection: &gio::DBusConnection, url: String, from: &'static str) {
    use gio::glib::{Variant, variant::ToVariant as _};
    let options: std::collections::HashMap<String, Variant> = std::collections::HashMap::new();
    connection.call(
        Some("org.freedesktop.portal.Desktop"),
        "/org/freedesktop/portal/desktop",
        "org.freedesktop.portal.OpenURI",
        "OpenURI",
        Some(&("", url.as_str(), options).to_variant()),
        None,
        gio::DBusCallFlags::NONE,
        -1,
        None::<&gio::Cancellable>,
        move |reply| {
            if reply.is_err() {
                spawn_detached(Command::new("xdg-open").arg(&url), "xdg-open", from);
            }
        },
    );
}

/// Starts `command` (`name` in the diagnostics of `from`) detached: its own process group, stdin and stdout
/// `/dev/null`, stderr this process's; reaped by a thread while this process lives. Also the new windows of a window
/// (UI-282) and of the tray (UI-218).
pub(crate) fn spawn_detached(command: &mut Command, name: &str, from: &str) {
    match command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .process_group(0)
        .spawn()
    {
        Ok(mut child) => {
            std::thread::spawn(move || child.wait());
        }
        Err(error) => note!("{from}: cannot start {name}: {error}"),
    }
}
