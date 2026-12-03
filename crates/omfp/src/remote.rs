//! The command line's protocol client (03-protocol): opens one WebSocket on the daemon's `/api/ws`, says
//! `system.hello` as [`CLIENT_NAME`], then sends requests one at a time and reads the frames that follow. `omfp theme
//! set` calls one method with it; the tray of `omfp daemon --tray` follows the `index` topic.

use std::net::TcpStream;
use std::path::PathBuf;

use anyhow::{Context as _, bail};
use serde_json::{Value, json};
use tungstenite::stream::MaybeTlsStream;
use tungstenite::{Message, WebSocket};

use crate::daemon;

/// Client name announced in `system.hello`, recorded as provenance (PRT-033).
pub const CLIENT_NAME: &str = "omfp/cli";
/// The protocol version this client speaks (PRT-004).
pub const PROTOCOL_VERSION: u64 = 1;

/// Which daemon to talk to: from the command line, else the local daemon of a data directory.
#[derive(Debug, Clone, Default, PartialEq, Eq, clap::Args)]
pub struct DaemonArgs {
    /// The daemon, e.g. `ws://host:7414/api/ws` or `http://host:7414` [default: the local daemon, on 127.0.0.1:7414].
    #[arg(long, value_name = "URL")]
    pub daemon: Option<String>,
    /// Access token (DMN-003) [default: the data directory's token file].
    #[arg(long)]
    pub token: Option<String>,
    /// Data directory of the local daemon, which holds its token [default: the daemon's, `~/.local/share/omfp-next`].
    #[arg(long)]
    pub data_dir: Option<PathBuf>,
}

/// Where to connect and with which token.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Target {
    pub url: String,
    pub token: String,
}

impl DaemonArgs {
    /// Resolves the target: `--daemon`, else the local daemon on its default address when one answers there;
    /// `--token`, else the token file of the data directory, whose default is only looked up when it is needed.
    pub fn target(&self) -> anyhow::Result<Target> {
        let url = if let Some(daemon) = &self.daemon {
            websocket_url(daemon)
        } else {
            let addr = daemon::reachable(daemon::DEFAULT_LISTEN);
            if !daemon::answers(addr) {
                bail!(
                    "no daemon is running on {addr}: start one with `omfp daemon` or `omfp desktop`, or pass \
                     --daemon <url>"
                );
            }
            format!("ws://{addr}/api/ws")
        };
        Ok(Target {
            url,
            token: self.token()?,
        })
    }

    /// `--token`, else the token file of `--data-dir` or the default data directory.
    fn token(&self) -> anyhow::Result<String> {
        if let Some(token) = &self.token {
            return Ok(token.clone());
        }
        let data_dir = self
            .data_dir
            .clone()
            .or_else(|| {
                daemon::default_data_dir(std::env::var_os("HOME").map(PathBuf::from).as_deref())
            })
            .context(
                "cannot determine the data directory: pass --data-dir or --token, or set HOME",
            )?;
        daemon::read_token(&data_dir)
    }
}

/// The WebSocket URL of `--daemon`: `http(s)://` becomes `ws(s)://`, a missing scheme means `ws://`, and a URL
/// without a path gets `/api/ws`.
#[must_use]
pub fn websocket_url(daemon: &str) -> String {
    let (scheme, rest) = match daemon.split_once("://") {
        Some(("http" | "ws", rest)) => ("ws", rest),
        Some(("https" | "wss", rest)) => ("wss", rest),
        Some((other, rest)) => (other, rest),
        None => ("ws", daemon),
    };
    match rest.split_once('/') {
        None | Some((_, "")) => format!("{scheme}://{}/api/ws", rest.trim_end_matches('/')),
        Some(_) => format!("{scheme}://{rest}"),
    }
}

/// An authenticated connection to a daemon.
#[derive(Debug)]
pub struct Connection {
    ws: WebSocket<MaybeTlsStream<TcpStream>>,
    next_id: u64,
}

impl Connection {
    /// Connects to `target` and says `system.hello` (PRT-001).
    pub fn open(target: &Target) -> anyhow::Result<Self> {
        let (ws, _) = tungstenite::connect(target.url.as_str())
            .with_context(|| format!("cannot connect to the daemon at {}", target.url))?;
        let mut connection = Self { ws, next_id: 0 };
        connection.call(
            "system.hello",
            &json!({
                "token": target.token,
                "protocol": PROTOCOL_VERSION,
                "client": CLIENT_NAME,
            }),
        )?;
        Ok(connection)
    }

    /// Sends one request and waits for its response; other frames in between are dropped.
    pub fn call(&mut self, method: &str, params: &Value) -> anyhow::Result<Value> {
        self.next_id += 1;
        let id = format!("cli-{}", self.next_id);
        let request = json!({ "type": "request", "id": id, "method": method, "params": params });
        self.ws
            .send(Message::text(request.to_string()))
            .with_context(|| format!("{method}: cannot send the request"))?;
        loop {
            let frame = self.frame().with_context(|| method.to_owned())?;
            if frame["type"] == "response" && frame["id"] == id.as_str() {
                return if frame["ok"] == true {
                    Ok(frame["result"].clone())
                } else {
                    Err(failure(method, &frame["error"]))
                };
            }
        }
    }

    /// The next frame from the daemon (an event, a response, …), as JSON.
    pub fn frame(&mut self) -> anyhow::Result<Value> {
        loop {
            let text = match self.ws.read().context("the connection failed")? {
                Message::Text(text) => text,
                Message::Close(frame) => {
                    let reason = frame.map(|frame| format!(" ({}: {})", frame.code, frame.reason));
                    bail!(
                        "the daemon closed the connection{}",
                        reason.unwrap_or_default()
                    );
                }
                _ => continue,
            };
            return serde_json::from_str(text.as_str()).context("unexpected frame from the daemon");
        }
    }

    /// Closes the connection cleanly.
    pub fn close(mut self) -> anyhow::Result<()> {
        self.ws.close(None).context("cannot close the connection")?;
        // Reads until the daemon answers the close.
        loop {
            match self.ws.read() {
                Ok(_) => {}
                Err(tungstenite::Error::ConnectionClosed | tungstenite::Error::AlreadyClosed) => {
                    return Ok(());
                }
                Err(error) => return Err(error).context("cannot close the connection"),
            }
        }
    }
}

/// `<method> failed: <message> (<code>)` (PRT-011).
fn failure(method: &str, error: &Value) -> anyhow::Error {
    let message = error["message"].as_str().unwrap_or("no message");
    let code = error["code"].as_str().unwrap_or_default();
    anyhow::anyhow!("{method} failed: {message} ({code})")
}

#[cfg(test)]
mod tests {
    use super::*;

    // spec: UI-091
    #[test]
    fn daemon_urls_become_websocket_urls_on_api_ws() {
        for (given, expected) in [
            ("ws://127.0.0.1:7414/api/ws", "ws://127.0.0.1:7414/api/ws"),
            ("http://127.0.0.1:7414", "ws://127.0.0.1:7414/api/ws"),
            ("http://127.0.0.1:7414/", "ws://127.0.0.1:7414/api/ws"),
            ("https://omfp.example.com", "wss://omfp.example.com/api/ws"),
            (
                "wss://omfp.example.com/proxy/api/ws",
                "wss://omfp.example.com/proxy/api/ws",
            ),
            ("localhost:7414", "ws://localhost:7414/api/ws"),
        ] {
            assert_eq!(websocket_url(given), expected, "{given}");
        }
    }

    // spec: UI-091
    #[test]
    fn the_token_comes_from_the_data_dir_unless_given() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("token"), "abc\n").unwrap();
        let args = DaemonArgs {
            daemon: Some("http://127.0.0.1:1".into()),
            token: None,
            data_dir: Some(dir.path().into()),
        };
        assert_eq!(
            args.target().unwrap(),
            Target {
                url: "ws://127.0.0.1:1/api/ws".into(),
                token: "abc".into()
            }
        );

        let given = DaemonArgs {
            token: Some("given".into()),
            ..args
        };
        assert_eq!(given.target().unwrap().token, "given");
    }

    // spec: PRT-011
    #[test]
    fn a_failure_names_the_method_the_message_and_the_code() {
        assert_eq!(
            failure(
                "system.hello",
                &json!({ "code": "unauthorized", "message": "invalid token" })
            )
            .to_string(),
            "system.hello failed: invalid token (unauthorized)"
        );
    }
}
