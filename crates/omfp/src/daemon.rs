//! The TypeScript daemon (D-25) as the shell sees it: the program that runs it, its default data directory and
//! address (D-36), the line it prints on stdout once it listens, and the files of its data directory the shell reads.

use std::ffi::{OsStr, OsString};
use std::io::{Read as _, Write as _};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, TcpStream, ToSocketAddrs as _};
use std::os::unix::process::CommandExt as _;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

use anyhow::{Context as _, bail};

/// Names the daemon's program instead of the one shipped beside `omfp` (development and tests: the TypeScript
/// sources' `ui/packages/daemon/src/main.ts`, which runs with the `bun` on `PATH`).
pub const PROGRAM_VARIABLE: &str = "OMFP_DAEMON_BIN";
/// The daemon's program shipped beside `omfp`.
pub const PROGRAM_NAME: &str = "omfp-daemon";
/// The daemon's address when its command line names none (`--listen`).
pub const DEFAULT_LISTEN: SocketAddr = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 7414);
/// How long the probe of a running daemon waits for its answer.
const PROBE_TIMEOUT: Duration = Duration::from_secs(2);

/// The daemon's program: `OMFP_DAEMON_BIN` (`variable`), else `omfp-daemon` beside this executable (`exe`) or, in a
/// macOS app bundle, in its `Contents/Resources`, else `omfp-daemon` on `PATH`.
#[must_use]
pub fn program(variable: Option<OsString>, exe: Option<&Path>) -> PathBuf {
    if let Some(program) = variable.filter(|program| !program.is_empty()) {
        return program.into();
    }
    let dir = exe.and_then(Path::parent);
    let candidates = [
        dir.map(|dir| dir.join(PROGRAM_NAME)),
        dir.map(|dir| dir.join("../Resources").join(PROGRAM_NAME)),
    ];
    candidates
        .into_iter()
        .flatten()
        .find(|candidate| candidate.is_file())
        .unwrap_or_else(|| PROGRAM_NAME.into())
}

/// The daemon's program for this process.
#[must_use]
pub fn current_program() -> PathBuf {
    program(
        std::env::var_os(PROGRAM_VARIABLE),
        std::env::current_exe().ok().as_deref(),
    )
}

/// The daemon's default data directory (D-36), the one it takes without `--data`: `~/.local/share/omfp-next`.
#[must_use]
pub fn default_data_dir(home: Option<&Path>) -> Option<PathBuf> {
    home.map(|home| home.join(".local/share/omfp-next"))
}

/// The owner's token the daemon keeps in its data directory.
#[must_use]
pub fn token_file(data_dir: &Path) -> PathBuf {
    data_dir.join("token")
}

/// The log of a daemon started in the background by `omfp desktop` (its stderr, appended).
#[must_use]
pub fn log_file(data_dir: &Path) -> PathBuf {
    data_dir.join("daemon.log")
}

/// The stdout of a daemon started in the background by `omfp desktop`: the line it prints once it listens.
#[must_use]
pub fn ready_file(data_dir: &Path) -> PathBuf {
    data_dir.join("daemon.out")
}

/// The owner's token from the data directory's token file; never created here.
pub fn read_token(data_dir: &Path) -> anyhow::Result<String> {
    let path = token_file(data_dir);
    let token = std::fs::read_to_string(&path).with_context(|| {
        format!(
            "cannot read the token file {} (pass --token)",
            path.display()
        )
    })?;
    let token = token.trim();
    if token.is_empty() {
        bail!("the token file {} is empty (pass --token)", path.display());
    }
    Ok(token.to_owned())
}

/// `addr` as a client reaches it: a daemon listening on every interface is reached on loopback.
#[must_use]
pub fn reachable(addr: SocketAddr) -> SocketAddr {
    match addr.ip() {
        IpAddr::V4(ip) if ip.is_unspecified() => {
            SocketAddr::new(Ipv4Addr::LOCALHOST.into(), addr.port())
        }
        IpAddr::V6(ip) if ip.is_unspecified() => {
            SocketAddr::new(Ipv6Addr::LOCALHOST.into(), addr.port())
        }
        _ => addr,
    }
}

/// A `host:port` address, the host a name or an IP literal (`[::1]:7414`).
pub fn parse_address(address: &str) -> anyhow::Result<SocketAddr> {
    address
        .to_socket_addrs()
        .with_context(|| format!("{address}: not host:port"))?
        .next()
        .with_context(|| format!("{address}: no address"))
}

/// The line the daemon prints on stdout once it listens, `ws://<host>:<port>/api/ws <token>`: its address and token.
#[must_use]
pub fn parse_ready(line: &str) -> Option<(SocketAddr, String)> {
    let (url, token) = line.trim().split_once(' ')?;
    let address = url.strip_prefix("ws://")?.strip_suffix("/api/ws")?;
    let token = token.trim();
    if token.is_empty() || token.contains(' ') {
        return None;
    }
    Some((parse_address(address).ok()?, token.to_owned()))
}

/// Whether an omfp daemon answers on `addr`: its `/theme.css` (every omfp daemon serves one, empty without a theme)
/// answers 200.
#[must_use]
pub fn answers(addr: SocketAddr) -> bool {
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

/// The daemon's default config folder (D-36), the one it takes without `--config`: `~/.config/omfp-next`.
#[must_use]
pub fn default_config_dir(home: Option<&Path>) -> Option<PathBuf> {
    home.map(|home| home.join(".config/omfp-next"))
}

/// The user theme file the daemon follows in its config folder (DMN-1073).
#[must_use]
pub fn theme_file(config_dir: &Path) -> PathBuf {
    config_dir.join("theme.css")
}

/// The value of the daemon's option `name` (`--data`, `--listen`) in its command line `args`, `--name value` or
/// `--name=value`; the last one wins.
#[must_use]
pub fn option_value<'a>(args: &'a [OsString], name: &str) -> Option<&'a OsStr> {
    let mut value = None;
    let mut args = args.iter();
    while let Some(arg) = args.next() {
        let Some(arg) = arg.to_str() else { continue };
        if arg == name {
            value = args.next().map(OsString::as_os_str);
        } else if let Some(rest) = arg
            .strip_prefix(name)
            .and_then(|rest| rest.strip_prefix('='))
        {
            value = Some(OsStr::new(rest));
        }
    }
    value
}

/// `omfp daemon <args>`: becomes the daemon's program with `args`; returns only if it cannot.
#[must_use]
pub fn exec(args: &[OsString]) -> anyhow::Error {
    let program = current_program();
    let error = Command::new(&program).args(args).exec();
    anyhow::anyhow!("cannot run {}: {error}", program.display())
}

#[cfg(test)]
mod tests {
    use super::*;

    // spec: ARC-003
    #[test]
    fn the_daemon_program_is_the_variable_then_the_one_beside_omfp_then_path() {
        let dir = tempfile::tempdir().unwrap();
        let exe = dir.path().join("omfp");
        assert_eq!(
            program(Some("/src/main.ts".into()), Some(&exe)),
            PathBuf::from("/src/main.ts")
        );
        assert_eq!(program(None, Some(&exe)), PathBuf::from(PROGRAM_NAME));
        std::fs::write(dir.path().join(PROGRAM_NAME), "").unwrap();
        assert_eq!(
            program(Some("".into()), Some(&exe)),
            dir.path().join(PROGRAM_NAME)
        );
        assert_eq!(program(None, None), PathBuf::from(PROGRAM_NAME));

        // macOS (ENV-063): `omfp.app/Contents/MacOS/omfp` runs the launcher in `Contents/Resources`.
        let contents = dir.path().join("omfp.app/Contents");
        std::fs::create_dir_all(contents.join("MacOS")).unwrap();
        std::fs::create_dir_all(contents.join("Resources")).unwrap();
        std::fs::write(contents.join("Resources").join(PROGRAM_NAME), "").unwrap();
        assert_eq!(
            program(None, Some(&contents.join("MacOS/omfp"))),
            contents.join("MacOS/../Resources").join(PROGRAM_NAME)
        );
    }

    // spec: ARC-003
    #[test]
    fn the_ready_line_gives_the_address_and_the_token() {
        assert_eq!(
            parse_ready("ws://127.0.0.1:7414/api/ws t0k\n"),
            Some(("127.0.0.1:7414".parse().unwrap(), "t0k".to_owned()))
        );
        assert_eq!(
            parse_ready("ws://[::1]:40000/api/ws abc"),
            Some(("[::1]:40000".parse().unwrap(), "abc".to_owned()))
        );
        for wrong in [
            "",
            "ws://127.0.0.1:7414/api/ws",
            "http://127.0.0.1:7414/ t0k",
            "ws://127.0.0.1/api/ws t0k",
            "ws://127.0.0.1:7414/api/ws t0k more",
        ] {
            assert_eq!(parse_ready(wrong), None, "{wrong:?}");
        }
    }

    // spec: ARC-003
    #[test]
    fn a_daemon_on_every_interface_is_reached_on_loopback() {
        assert_eq!(
            reachable("0.0.0.0:7414".parse().unwrap()),
            "127.0.0.1:7414".parse().unwrap()
        );
        assert_eq!(
            reachable("[::]:7414".parse().unwrap()),
            "[::1]:7414".parse().unwrap()
        );
        assert_eq!(
            reachable("10.0.0.2:7414".parse().unwrap()),
            "10.0.0.2:7414".parse().unwrap()
        );
    }

    // spec: ARC-003
    #[test]
    fn the_token_comes_from_the_data_directory() {
        let dir = tempfile::tempdir().unwrap();
        assert!(read_token(dir.path()).is_err());
        std::fs::write(token_file(dir.path()), "  \n").unwrap();
        assert!(
            read_token(dir.path())
                .unwrap_err()
                .to_string()
                .contains("empty")
        );
        std::fs::write(token_file(dir.path()), "t0k\n").unwrap();
        assert_eq!(read_token(dir.path()).unwrap(), "t0k");
        assert_eq!(
            default_data_dir(Some(Path::new("/home/u"))),
            Some(PathBuf::from("/home/u/.local/share/omfp-next"))
        );
    }

    // spec: ARC-003
    #[test]
    fn a_daemon_is_found_only_where_an_omfp_daemon_answers() {
        let free = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = free.local_addr().unwrap();
        drop(free);
        assert!(!answers(addr));

        let serve = |status: &'static str| {
            let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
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

    // spec: ARC-003
    #[test]
    fn an_option_of_the_daemon_is_read_from_its_command_line() {
        let args: Vec<OsString> = [
            "--web",
            "/w",
            "--data",
            "/a",
            "--listen=127.0.0.1:1",
            "--data=/b",
        ]
        .into_iter()
        .map(OsString::from)
        .collect();
        assert_eq!(option_value(&args, "--data"), Some(OsStr::new("/b")));
        assert_eq!(
            option_value(&args, "--listen"),
            Some(OsStr::new("127.0.0.1:1"))
        );
        assert_eq!(option_value(&args, "--config"), None);
        assert_eq!(option_value(&args[..3], "--data"), None);
        assert_eq!(
            default_config_dir(Some(Path::new("/home/u"))),
            Some(PathBuf::from("/home/u/.config/omfp-next"))
        );
    }
}
