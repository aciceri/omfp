//! The `omfp` binary (D-15, D-25): `omfp desktop` opens a desktop window (feature `desktop`, M7) on the TypeScript
//! daemon, `omfp daemon` runs that daemon in the foreground (with `--tray`, shown in the system tray, DMN-128), `omfp
//! theme set` sets the UI theme of a running daemon (UI-091).

use std::ffi::OsString;
use std::process::ExitCode;

use clap::{CommandFactory, FromArgMatches, Parser, Subcommand};

/// omfp: many agent threads in parallel, from the browser or the desktop.
#[derive(Debug, Parser)]
#[command(name = "omfp")]
struct Omfp {
    #[command(subcommand)]
    command: Command,
}

#[derive(Debug, Subcommand)]
enum Command {
    /// Runs the daemon (the TypeScript daemon shipped beside omfp, or `OMFP_DAEMON_BIN`) in the foreground; every
    /// argument goes to it (`omfp daemon --help` prints its own).
    Daemon {
        /// Shows the daemon in the system tray (a status notifier item) with its threads, a menu to open windows and
        /// to quit it (DMN-128); the daemon then runs as a child of omfp. Before the daemon's arguments.
        #[cfg(all(feature = "desktop", target_os = "linux"))]
        #[arg(long)]
        tray: bool,
        #[arg(
            trailing_var_arg = true,
            allow_hyphen_values = true,
            value_name = "DAEMON ARGS"
        )]
        args: Vec<OsString>,
    },
    /// The UI theme of a running daemon (UI-091).
    #[command(subcommand)]
    Theme(omfp::theme::Command),
    /// Opens a desktop window on the local daemon, starting it in the background if needed (D-15, D-16), or with
    /// `--connect` on another daemon.
    #[cfg(feature = "desktop")]
    Desktop(omfp::desktop::Args),
}

fn main() -> ExitCode {
    let args: Vec<_> = std::env::args_os().collect();
    // The release `omfp.app` runs its executable without arguments (ENV-063).
    #[cfg(all(feature = "desktop", target_os = "macos"))]
    let args = omfp::launch::args(args, std::env::current_exe().ok().as_deref());
    let matches = Omfp::command()
        .version(env!("CARGO_PKG_VERSION"))
        .get_matches_from(args);
    let omfp = Omfp::from_arg_matches(&matches).unwrap_or_else(|error| error.exit());
    match omfp.command {
        #[cfg(all(feature = "desktop", target_os = "linux"))]
        Command::Daemon { tray: true, args } => match omfp::tray::run_daemon(&args) {
            Ok(code) => ExitCode::from(u8::try_from(code).unwrap_or(1)),
            Err(error) => failure("omfp daemon", &error),
        },
        Command::Daemon { args, .. } => failure("omfp daemon", &omfp::daemon::exec(&args)),
        Command::Theme(command) => match omfp::theme::run(&command) {
            Ok(message) => {
                println!("{message}");
                ExitCode::SUCCESS
            }
            Err(error) => failure("omfp theme", &error),
        },
        #[cfg(feature = "desktop")]
        Command::Desktop(args) => match omfp::desktop::run(&args) {
            Ok(code) => ExitCode::from(u8::try_from(code).unwrap_or(1)),
            Err(error) => failure("omfp desktop", &error),
        },
    }
}

/// Says `error` on stderr after `command`; the exit status of a failed command.
fn failure(command: &str, error: &anyhow::Error) -> ExitCode {
    eprintln!("{command}: {error:#}");
    ExitCode::FAILURE
}
