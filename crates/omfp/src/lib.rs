//! The `omfp` desktop shell (D-25): `omfp desktop` (feature `desktop`, M7) opens a Tauri window on the local
//! TypeScript daemon of a data directory, found or started in the background ([`daemon`]), or with `--connect` on
//! another daemon; `omfp daemon` runs that daemon in the foreground. The UI is the TypeScript web app in `ui/`, served
//! by the daemon.

/// `eprintln!` that never panics: a long-lived process (`omfp desktop`) outlives the terminal it was started from, and
/// then every write to stderr fails (DMN-355); its diagnostics are dropped instead.
#[allow(unused_macros)] // Only the `desktop` feature's modules print.
macro_rules! note {
    ($($arg:tt)*) => {{
        use std::io::Write as _;
        let _ = writeln!(std::io::stderr(), $($arg)*);
    }};
}

#[cfg(feature = "desktop")]
pub mod browser;
pub mod daemon;
#[cfg(feature = "desktop")]
pub mod desktop;
pub mod launch;
