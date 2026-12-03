//! The system's browser (UI-218, DMN-182): a link the window does not follow opens there, through the desktop portal's
//! `OpenURI` (else `xdg-open`) on Linux, `open` on macOS.

use std::os::unix::process::CommandExt as _;
use std::process::{Command, Stdio};

/// Opens `url` in the system's browser.
pub fn open_in_browser(url: &str) {
    #[cfg(target_os = "linux")]
    match gio::bus_get_sync(gio::BusType::Session, None::<&gio::Cancellable>) {
        Ok(connection) => open_uri(&connection, url.to_owned()),
        Err(_) => spawn_detached(Command::new("xdg-open").arg(url), "xdg-open"),
    }
    #[cfg(target_os = "macos")]
    spawn_detached(Command::new("/usr/bin/open").arg(url), "open");
}

/// The desktop portal's `OpenURI`, else `xdg-open` when the portal refuses.
#[cfg(target_os = "linux")]
fn open_uri(connection: &gio::DBusConnection, url: String) {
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
                spawn_detached(Command::new("xdg-open").arg(&url), "xdg-open");
            }
        },
    );
}

/// Starts `command` (`name` in diagnostics) detached: its own process group, stdin and stdout `/dev/null`, stderr this
/// process's; reaped by a thread while this process lives. Also the new windows of a window (UI-282).
pub(crate) fn spawn_detached(command: &mut Command, name: &str) {
    match command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .process_group(0)
        .spawn()
    {
        Ok(mut child) => {
            std::thread::spawn(move || child.wait());
        }
        Err(error) => note!("omfp desktop: cannot start {name}: {error}"),
    }
}
