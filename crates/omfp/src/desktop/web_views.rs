//! Web pages as native views over the desktop window's page (UI-682..UI-686; spikes S-16 and S-17). The kit's
//! `WebView` (UI-670) is an `<iframe>` elsewhere, and sites that refuse framing (`X-Frame-Options`, CSP
//! `frame-ancestors`: Google's sign-in) stay blank there whatever the engine. In this window it is a placeholder
//! instead, and the window draws a web view of its own over it: a top-level page, so framing rules do not apply.
//!
//! An initialization script of the daemon's top-level page ([`script`]) reports every placeholder each time one
//! changes — the part of it that shows, cut by the viewport and every ancestor clipping it, and whether anything of the
//! page lies on top of it — and posts the commands of a widget's `WebView` handle (reload, back, forward, focus, blur,
//! post). It posts to a channel only that script knows (DMN-182): a script message handler named after the window's
//! nonce on Linux (as the zoom does, UI-283), a navigation of a hidden frame to `omfp-web-views:?n=<nonce>&m=…` on
//! macOS (as the notifications do, UI-252). [`Views`] keeps one view per placeholder through a platform [`Engine`]:
//! `WebKitGTK` views in a `gtk::Overlay` on Linux (`gtk`; Tauri's child webviews are packed into a `GtkBox` there and
//! ignore their position, S-17), Tauri child webviews on macOS (`macos`). Each view tells the page where it went
//! (`__omfpWebViews.navigated`), when it loaded and when it took or lost the keyboard focus (`focused`), which
//! `WebView` hands to the widget. On Linux it also tells the page of a right click its page left alone (`menu`), and
//! omfp's page menu opens there; its editing commands come back as `{"edit": …}` (UI-1007).
//!
//! A native view is always on top of the page, so omfp's own UI (the `:` line, dialogs, another panel) would show under
//! it. While anything covers a placeholder the view hides, behind a capture of it in the placeholder where the engine
//! can take one (Linux); uncovered, the view shows again (S-16's freeze). The view hides only once the page says the
//! capture is on screen (`{"captured": id, "generation": n}`, two animation frames after it decoded), or after
//! [`CAPTURE_TIMEOUT`] at the latest: hidden earlier, the place would show empty for a few frames. A view that has the
//! keyboard focus gives it back to the window's page when it hides, freezes or closes, so what covers it gets the keys
//! (UI-688).
//!
//! A widget's messages reach its page (UI-687) through a script of the view run in its top frame: the window calls
//! `window.omfp.deliver(key, json)` there, with a key only the view's channel script knows, so the page's own code
//! cannot pass itself off as the widget. On Linux the page's posts carry its view's route: the window activates the
//! channel of each new document of a view with it (`window.omfp.activate(key, route)`), and maps the route to the
//! view's placeholder.
//!
//! A page's `window.open` with a user's gesture, in a view whose widget opens new windows itself, makes a view of its
//! own on Linux (UI-698): a `WebKitGTK` view related to the opener's, so the new page has `window.opener` and the opener
//! a live handle on it. It waits, hidden, under a token the widget gets with `onOpenWindow`, until a placeholder with
//! that `data-popup` adopts it, or [`POPUP_WAIT`] passed. Such a view shares its opener's user content manager
//! (`WebKit` copies the opener's page configuration into it): its page runs the opener's scripts and posts through the
//! opener's channel, which the route tells apart.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use tauri::Url;

use super::{Navigation, navigation};

#[cfg(target_os = "linux")]
mod gtk;
#[cfg(target_os = "macos")]
mod macos;

#[cfg(target_os = "linux")]
pub use gtk::{check_sandbox, follow, probe};
#[cfg(target_os = "macos")]
pub use macos::{SharedViews, on_navigation, start};

/// A placeholder as the page reports it, in the page's CSS pixels.
#[derive(Debug, Clone, PartialEq)]
pub struct Slot {
    /// The placeholder's id: one view per id.
    pub id: String,
    /// The page it asks for: `about:blank` for a placeholder adopting a page's new window before it went anywhere.
    pub url: String,
    /// The token of the new window a page opened that the placeholder adopts (UI-698), as `onOpenWindow` gave it.
    pub popup: Option<String>,
    /// The part of the placeholder that shows, in the viewport.
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    /// Whether the placeholder shows at all (not in a hidden tab, not cut away entirely).
    pub visible: bool,
    /// Whether anything of the page lies on top of it.
    pub covered: bool,
}

/// Where a view goes in the window, in logical pixels.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Placement {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

/// What a widget's `WebView` handle asks of its page (UI-685).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Command {
    Reload,
    Back,
    Forward,
}

/// An editing command omfp's menu over a view's page runs there (UI-1007, Linux): the macOS window draws no such menu.
#[cfg(any(target_os = "linux", test))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Edit {
    Cut,
    Copy,
    Paste,
    SelectAll,
}

/// What a widget's `WebView` gives its page beyond the URL (UI-687): scripts run in the page at document start, whether
/// the page gets `window.omfp.post` to send the widget messages, and whether the widget opens the page's new windows
/// itself (UI-696). A change makes a new view.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Setup {
    pub scripts: Vec<String>,
    pub channel: bool,
    /// The widget has `onOpenWindow`: a link to a new window is handed to it, not opened in the view, and a script's
    /// `window.open` with a user's gesture makes a view it can adopt (UI-698).
    pub windows: bool,
}

/// What the page posts.
#[derive(Debug, Clone, PartialEq)]
pub enum Message {
    /// Every placeholder, the setups of those whose setup is new or changed, and the viewport's width in CSS pixels
    /// (macOS derives the page zoom from it).
    Slots {
        slots: Vec<Slot>,
        setups: Vec<(String, Setup)>,
        viewport_width: f64,
    },
    /// A command for the view of placeholder `id`.
    Command { id: String, command: Command },
    /// The view of placeholder `id` takes the keyboard focus (`true`) or gives it back to the window's page (UI-688).
    Focus { id: String, focus: bool },
    /// A widget's message for the page of placeholder `id`, as JSON (UI-687).
    Post { id: String, json: String },
    /// The capture of freeze `generation` of placeholder `id` is on screen: its view can hide.
    Captured { id: String, generation: u64 },
    /// An editing command for the page of placeholder `id`, from omfp's menu over it (UI-1007).
    #[cfg(any(target_os = "linux", test))]
    Edit { id: String, edit: Edit },
}

/// A message of [`script`]: `{"slots": […], "setups": {id: {"scripts": […], "channel": …, "windows": …}}, "vw": …}`
/// (`windows` may be left out: `false`),
/// `{"command": "back", "id": …}` (also `"focus"` and `"blur"`), `{"post": "<json>", "id": …}`,
/// `{"captured": id, "generation": n}` or, on Linux, `{"edit": "paste", "id": …}` (also `"cut"`, `"copy"` and
/// `"selectAll"`); `None` for anything else. A slot or setup entry of the wrong shape is left out.
#[must_use]
pub fn parse_message(json: &str) -> Option<Message> {
    let message: serde_json::Value = serde_json::from_str(json).ok()?;
    if let Some(command) = message.get("command") {
        let id = message.get("id")?.as_str()?.to_owned();
        let command = match command.as_str()? {
            "reload" => Command::Reload,
            "back" => Command::Back,
            "forward" => Command::Forward,
            "focus" => return Some(Message::Focus { id, focus: true }),
            "blur" => return Some(Message::Focus { id, focus: false }),
            _ => return None,
        };
        return Some(Message::Command { id, command });
    }
    if let Some(post) = message.get("post") {
        let json = post.as_str()?.to_owned();
        let id = message.get("id")?.as_str()?.to_owned();
        return Some(Message::Post { id, json });
    }
    if let Some(captured) = message.get("captured") {
        return Some(Message::Captured {
            id: captured.as_str()?.to_owned(),
            generation: message.get("generation")?.as_u64()?,
        });
    }
    #[cfg(any(target_os = "linux", test))]
    if let Some(edit) = message.get("edit") {
        let id = message.get("id")?.as_str()?.to_owned();
        let edit = match edit.as_str()? {
            "cut" => Edit::Cut,
            "copy" => Edit::Copy,
            "paste" => Edit::Paste,
            "selectAll" => Edit::SelectAll,
            _ => return None,
        };
        return Some(Message::Edit { id, edit });
    }
    let slots = message
        .get("slots")?
        .as_array()?
        .iter()
        .filter_map(|entry| {
            let number = |key: &str| entry.get(key)?.as_f64().filter(|value| value.is_finite());
            let flag = |key: &str| entry.get(key)?.as_bool();
            Some(Slot {
                id: entry.get("id")?.as_str()?.to_owned(),
                url: entry.get("url")?.as_str()?.to_owned(),
                popup: entry
                    .get("popup")
                    .and_then(serde_json::Value::as_str)
                    .map(str::to_owned),
                x: number("x")?,
                y: number("y")?,
                width: number("w")?,
                height: number("h")?,
                visible: flag("visible")?,
                covered: flag("covered")?,
            })
        })
        .collect();
    let setups = message
        .get("setups")
        .and_then(serde_json::Value::as_object)
        .into_iter()
        .flatten()
        .filter_map(|(id, setup)| {
            let scripts = setup
                .get("scripts")?
                .as_array()?
                .iter()
                .map(|script| script.as_str().map(str::to_owned))
                .collect::<Option<Vec<_>>>()?;
            let channel = setup.get("channel")?.as_bool()?;
            let windows = match setup.get("windows") {
                None => false,
                Some(windows) => windows.as_bool()?,
            };
            Some((
                id.clone(),
                Setup {
                    scripts,
                    channel,
                    windows,
                },
            ))
        })
        .collect();
    let viewport_width = message
        .get("vw")
        .and_then(serde_json::Value::as_f64)
        .unwrap_or(0.0);
    Some(Message::Slots {
        slots,
        setups,
        viewport_width,
    })
}

/// The largest message between a page and its widget (UI-687), either way, in bytes of JSON: a bigger one is dropped.
pub const MAX_PAGE_MESSAGE: usize = 1 << 20;

/// The JavaScript that hands the widget of placeholder `id` the message `json` its page posted (UI-687).
#[must_use]
pub fn message_call(id: &str, json: &str) -> String {
    format!(
        "window.__omfpWebViews?.message({}, {})",
        serde_json::Value::from(id),
        serde_json::Value::from(json)
    )
}

/// The JavaScript, run in a view's page, that hands the page's `window.omfp.listen` listeners the widget's message
/// `json` (UI-687), signed with the `key` of the view's [`channel_script`].
#[must_use]
pub fn deliver_call(key: &str, json: &str) -> String {
    format!(
        "window.omfp?.deliver?.({}, {})",
        serde_json::Value::from(key),
        serde_json::Value::from(json)
    )
}

/// The JavaScript that tells the page the view of placeholder `id` took (`true`) or lost the keyboard focus (UI-688).
#[must_use]
pub fn focused_call(id: &str, focused: bool) -> String {
    format!(
        "window.__omfpWebViews?.focused({}, {focused})",
        serde_json::Value::from(id)
    )
}

/// What a right click in a view's page was on (UI-1007): where, in the window's page's CSS pixels, the link and image
/// under the pointer, whether it was in a text field or on selected text, and where the page can go.
#[cfg(any(target_os = "linux", test))]
#[derive(Debug, Clone, PartialEq)]
#[expect(
    clippy::struct_excessive_bools,
    reason = "what WebKit's hit test and history say"
)]
pub struct MenuAt {
    pub x: f64,
    pub y: f64,
    pub link: Option<String>,
    pub image: Option<String>,
    pub editable: bool,
    pub selection: bool,
    pub can_go_back: bool,
    pub can_go_forward: bool,
}

/// The JavaScript that tells the page of a right click in the page of placeholder `id`, for omfp's menu (UI-1007).
#[cfg(any(target_os = "linux", test))]
#[must_use]
pub fn menu_call(id: &str, at: &MenuAt) -> String {
    let detail = serde_json::json!({
        "x": at.x,
        "y": at.y,
        "link": at.link,
        "image": at.image,
        "editable": at.editable,
        "selection": at.selection,
        "canGoBack": at.can_go_back,
        "canGoForward": at.can_go_forward,
    });
    format!(
        "window.__omfpWebViews?.menu({}, {detail})",
        serde_json::Value::from(id)
    )
}

/// The script message handler a view's page posts its widget's messages to on Linux (UI-687): each post is the route of
/// the view its document is in, a space and the message's JSON ([`routed`]).
pub const PAGE_HANDLER: &str = "omfp";

/// The scheme of a page's messages to its widget on macOS (UI-687): navigations of hidden frames.
pub const MESSAGE_SCHEME: &str = "omfp-web-view-message";

/// The script giving a view's page `window.omfp` (UI-687): `post(data)` hands `data` as JSON to its widget's
/// `onMessage`, through [`PAGE_HANDLER`] or navigations to [`MESSAGE_SCHEME`] (data without a JSON form throws);
/// `listen(listener)` calls `listener(data)` with each message of the widget's `post` and returns the function that
/// stops it. The window delivers those with [`deliver_call`]: `deliver` ignores a call without the view's `key`, which
/// the page's own code never sees. `JSON.parse` is taken before the page runs, so the page cannot read the messages
/// by replacing it.
///
/// Through [`PAGE_HANDLER`] a post carries the route of the document's view, which the window hands it with
/// [`activate_call`] (signed with `key` too) once the document committed and the view has a placeholder: views a page
/// opened with `window.open` share their opener's scripts and handler (UI-698), so only the route says which view's page
/// posted. Posts before that wait, up to 256 of them.
#[must_use]
pub fn channel_script(transport: Transport, key: &str) -> String {
    let (send, route) = match transport {
        Transport::Handler => (
            format!(
                "(route, json) => window.webkit.messageHandlers[{}].postMessage(`${{route}} ${{json}}`)",
                serde_json::Value::from(PAGE_HANDLER)
            ),
            "null",
        ),
        Transport::Frames => (
            format!(
                "(_, json) => {{ const frame = document.createElement(\"iframe\"); frame.hidden = true; \
                 frame.src = `{MESSAGE_SCHEME}:?${{new URLSearchParams({{ m: json }})}}`; \
                 (document.body ?? document.documentElement).append(frame); setTimeout(() => frame.remove(), 1000); }}"
            ),
            "\"\"",
        ),
    };
    format!(
        "(() => {{\n  const send = {send};\n  const KEY = {};\n  let route = {route};\n{CHANNEL}",
        serde_json::Value::from(key)
    )
}

/// The JavaScript, run in a view's page, that hands its channel the `route` of its view, signed with the `key` of the
/// view's [`channel_script`]: the page's posts carry it from then on.
#[cfg(any(target_os = "linux", test))]
#[must_use]
pub fn activate_call(key: &str, route: &str) -> String {
    format!(
        "window.omfp?.activate?.({}, {})",
        serde_json::Value::from(key),
        serde_json::Value::from(route)
    )
}

/// The route and the JSON of a post to [`PAGE_HANDLER`]; `None` for a post of another shape.
#[cfg(any(target_os = "linux", test))]
#[must_use]
pub fn routed(post: &str) -> Option<(&str, &str)> {
    post.split_once(' ').filter(|(route, _)| !route.is_empty())
}

// The page shares this script's world and can replace any built-in after document start, so the listeners live in a
// null-prototype object reached only by property access, `for…in` and direct calls: no method or setter of the page
// ever sees them (a replaced `Set.prototype.add` would get the registry as `this`, then call each listener itself).
const CHANNEL: &str = r#"  const parse = JSON.parse;
  const stringify = JSON.stringify;
  const listeners = Object.create(null);
  let next = 0;
  const waiting = Object.create(null);
  let first = 0;
  let last = 0;
  const post = (data) => {
    const json = stringify(data);
    if (json === undefined) throw new TypeError("omfp.post: the data has no JSON form");
    if (route !== null) {
      send(route, json);
    } else if (last - first < 256) {
      waiting[last] = json;
      last += 1;
    }
  };
  const activate = (key, to) => {
    if (key !== KEY || typeof to !== "string") return;
    route = to;
    for (; first < last; first += 1) {
      send(route, waiting[first]);
      delete waiting[first];
    }
  };
  const listen = (listener) => {
    if (typeof listener !== "function") throw new TypeError("omfp.listen: the listener is not a function");
    const id = next;
    next += 1;
    listeners[id] = listener;
    return () => {
      delete listeners[id];
    };
  };
  const deliver = (key, json) => {
    if (key !== KEY) return;
    let data;
    try {
      data = parse(json);
    } catch {
      return;
    }
    for (const id in listeners) {
      const listener = listeners[id];
      try {
        listener(data);
      } catch (error) {
        globalThis.reportError?.(error);
      }
    }
  };
  Object.defineProperty(window, "omfp", { value: Object.freeze({ post, listen, deliver, activate }) });
})();"#;

/// The script that reports a macOS view's same-document navigations (UI-685): `history.pushState`, `replaceState`,
/// back and forward within the document and hash changes load nothing, so no page load reports them; this posts the
/// new address to [`MESSAGE_SCHEME`] (`?u=<url>`) instead. It also posts whether the page has the keyboard focus
/// (`?f=1`, `?f=0`, UI-688) when it changes: the engine cannot read the view's first responder.
#[cfg(target_os = "macos")]
#[must_use]
pub fn location_script() -> String {
    format!(
        "(() => {{\n  const tell = (key, value) => {{\n    const frame = document.createElement(\"iframe\");\n    \
         frame.hidden = true;\n    \
         frame.src = `{MESSAGE_SCHEME}:?${{new URLSearchParams({{ [key]: value }})}}`;\n    \
         (document.body ?? document.documentElement).append(frame);\n    setTimeout(() => frame.remove(), 1000);\n  \
         }};\n  let last = location.href;\n  const report = () => {{\n    if (location.href === last) return;\n    \
         last = location.href;\n    tell(\"u\", last);\n  \
         }};\n  for (const name of [\"pushState\", \"replaceState\"]) {{\n    const original = history[name];\n    \
         history[name] = function (...args) {{\n      const result = original.apply(this, args);\n      report();\n      \
         return result;\n    }};\n  }}\n  addEventListener(\"popstate\", report);\n  \
         addEventListener(\"hashchange\", report);\n  let focused = false;\n  const focus = () => {{\n    \
         if (document.hasFocus() === focused) return;\n    focused = !focused;\n    tell(\"f\", focused ? \"1\" : \"0\");\n  \
         }};\n  addEventListener(\"focus\", focus);\n  addEventListener(\"blur\", () => setTimeout(focus, 0));\n}})();"
    )
}

/// What a navigation to [`MESSAGE_SCHEME`] carries on macOS.
#[cfg(any(target_os = "macos", test))]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PagePost {
    /// The JSON of `window.omfp.post(data)` (UI-687).
    Message(String),
    /// The page's address after a same-document navigation (UI-685).
    Location(String),
    /// Whether the page has the keyboard focus now (UI-688).
    Focus(bool),
}

/// What a navigation to [`MESSAGE_SCHEME`] carries; `None` for any other URL.
#[cfg(any(target_os = "macos", test))]
#[must_use]
pub fn page_post(url: &Url) -> Option<PagePost> {
    if url.scheme() != MESSAGE_SCHEME {
        return None;
    }
    url.query_pairs()
        .find_map(|(key, value)| match key.as_ref() {
            "m" => Some(PagePost::Message(value.into_owned())),
            "u" => Some(PagePost::Location(value.into_owned())),
            "f" => Some(PagePost::Focus(value == "1")),
            _ => None,
        })
}

/// The scheme of the page's messages on macOS (UI-686).
pub const SCHEME: &str = "omfp-web-views";

/// The message of a navigation to [`SCHEME`] signed with the window's `nonce` (DMN-182); `None` for any other URL or
/// a message without the nonce.
#[cfg(any(target_os = "macos", test))]
#[must_use]
pub fn posted(url: &Url, nonce: &str) -> Option<Message> {
    if url.scheme() != SCHEME {
        return None;
    }
    let mut signed = false;
    let mut message = None;
    for (key, value) in url.query_pairs() {
        match key.as_ref() {
            "n" => signed = value == nonce,
            "m" => message = Some(value.into_owned()),
            _ => {}
        }
    }
    signed.then(|| parse_message(&message?)).flatten()
}

/// Where the view of `slot` goes when the page is zoomed by `zoom` (UI-683): the page's CSS pixels are `zoom` logical
/// pixels each. `None` while the placeholder does not show: the view hides.
#[must_use]
pub fn placement(slot: &Slot, zoom: f64) -> Option<Placement> {
    if !slot.visible || slot.width < 1.0 || slot.height < 1.0 || zoom.is_nan() || zoom <= 0.0 {
        return None;
    }
    #[expect(
        clippy::cast_possible_truncation,
        reason = "a window's coordinates are far within i32"
    )]
    let pixel = |value: f64| (value * zoom).round() as i32;
    let (left, top) = (pixel(slot.x), pixel(slot.y));
    Some(Placement {
        x: left,
        y: top,
        width: pixel(slot.x + slot.width) - left,
        height: pixel(slot.y + slot.height) - top,
    })
}

/// Whether a native view shows `url` in the window on the daemon at `origin` (UI-684): a web page of another origin;
/// never the daemon's own pages (the token's), never another scheme.
#[must_use]
pub fn shows(url: &Url, origin: &str) -> bool {
    matches!(url.scheme(), "http" | "https") && navigation(url, origin) == Navigation::External
}

/// Whether a native view may load `url` in its page or one of its frames (UI-684): what [`shows`] lets through, and
/// documents without an origin of their own (`about:`, `blob:`, `data:`), which pages use in their frames; never the
/// daemon's pages, never another scheme — a redirect or a link included.
#[must_use]
pub fn view_loads(url: &Url, origin: &str) -> bool {
    match url.scheme() {
        "http" | "https" => shows(url, origin),
        "about" | "blob" | "data" => true,
        _ => false,
    }
}

/// Whether placeholder `slot` gets a view on the daemon at `origin`: a page [`shows`] lets through, or `about:blank`
/// while it adopts a page's new window that went nowhere yet (UI-698).
fn wanted(slot: &Slot, origin: &str) -> bool {
    Url::parse(&slot.url).is_ok_and(|url| shows(&url, origin))
        || (slot.popup.is_some() && slot.url == "about:blank")
}

/// How the page's script posts to the window.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Transport {
    /// A `WebKit` script message handler (Linux).
    Handler,
    /// Navigations of hidden frames to [`SCHEME`] (macOS: Tauri registers no handler of ours).
    Frames,
}

/// The script message handler of the window of `nonce`: only the window's own script knows it (DMN-182).
fn handler(nonce: &str) -> String {
    format!("omfpWebViews-{nonce}")
}

/// The page's side (UI-682), for the top-level page of the daemon's `origin` only (DMN-182): reports the placeholders
/// of `WebView`s (`[data-omfp-web-view]`) at every animation frame where they changed, and defines
/// `window.__omfpWebViews`, which tells `WebView` to draw a placeholder, carries its handle's commands and lets the
/// window show and drop a view's capture and report where the view went.
#[must_use]
pub fn script(origin: &str, nonce: &str, transport: Transport) -> String {
    let value = |text: &str| serde_json::Value::from(text).to_string();
    format!(
        "(() => {{\n  const ORIGIN = {};\n  const NONCE = {};\n  const HANDLER = {};\n  const SCHEME = {};\n  \
         const FRAMES = {};\n{BRIDGE}",
        value(origin),
        value(nonce),
        value(&handler(nonce)),
        value(SCHEME),
        transport == Transport::Frames,
    )
}

const BRIDGE: &str = r#"  if (window.top !== window || location.origin !== ORIGIN || window.__omfpWebViews) return;
  const SELECTOR = "[data-omfp-web-view]";
  // Points sampled inside a placeholder to find whether another element is on top of it: a 5 × 5 grid, inset by 2 px
  // so that a neighbour's border does not count.
  const GRID = 5;
  const INSET = 2;
  // The frame around a widget: its own controls (a floating panel's bar and resize corner) do not cover it.
  const FRAME = ".omfp-floating-widget, .omfp-floating-file";
  // Not covering either: a splitter's grab area reaches a few pixels over the cells beside it (UI-683).
  const EDGE = ".omfp-splitter";
  let last = "";
  // The setup (`data-setup`: `{ scripts, channel }`) the window last got for each placeholder id (UI-687).
  let known = new Map();

  function send(json) {
    if (!FRAMES) {
      window.webkit?.messageHandlers?.[HANDLER]?.postMessage(json);
      return;
    }
    const frame = document.createElement("iframe");
    frame.hidden = true;
    frame.src = `${SCHEME}:?${new URLSearchParams({ n: NONCE, m: json })}`;
    (document.body ?? document.documentElement).append(frame);
    setTimeout(() => frame.remove(), 1000);
  }

  // The part of `element` that can show: its box cut by the viewport and by every ancestor clipping its overflow.
  function shown(element) {
    const box = element.getBoundingClientRect();
    let left = Math.max(box.left, 0);
    let top = Math.max(box.top, 0);
    let right = Math.min(box.right, window.innerWidth);
    let bottom = Math.min(box.bottom, window.innerHeight);
    for (let parent = element.parentElement; parent !== null; parent = parent.parentElement) {
      const style = getComputedStyle(parent);
      if (style.overflowX === "visible" && style.overflowY === "visible") continue;
      const clip = parent.getBoundingClientRect();
      const clipLeft = clip.left + parent.clientLeft;
      const clipTop = clip.top + parent.clientTop;
      left = Math.max(left, clipLeft);
      top = Math.max(top, clipTop);
      right = Math.min(right, clipLeft + parent.clientWidth);
      bottom = Math.min(bottom, clipTop + parent.clientHeight);
    }
    return { left, top, width: Math.max(0, right - left), height: Math.max(0, bottom - top) };
  }

  function covered(element, rect) {
    const frame = element.closest(FRAME) ?? element;
    for (let row = 0; row < GRID; row += 1) {
      for (let column = 0; column < GRID; column += 1) {
        const x = rect.left + INSET + ((rect.width - 2 * INSET) * column) / (GRID - 1);
        const y = rect.top + INSET + ((rect.height - 2 * INSET) * row) / (GRID - 1);
        const top = document.elementFromPoint(x, y);
        if (top !== null && !frame.contains(top) && top.closest(EDGE) === null) return true;
      }
    }
    return false;
  }

  function report() {
    const slots = [];
    const setups = {};
    const present = new Set();
    for (const element of document.querySelectorAll(SELECTOR)) {
      const rect = shown(element);
      const visible =
        rect.width > 2 * INSET &&
        rect.height > 2 * INSET &&
        element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
      const id = element.dataset.omfpWebView;
      slots.push({
        id,
        url: element.dataset.url ?? "about:blank",
        // The new window of a page this placeholder adopts (UI-698): left out of the JSON without one.
        popup: element.dataset.popup,
        x: rect.left,
        y: rect.top,
        w: rect.width,
        h: rect.height,
        visible,
        covered: visible && covered(element, rect),
      });
      present.add(id);
      const setup = element.dataset.setup ?? '{"scripts":[],"channel":false}';
      if (known.get(id) !== setup) {
        try {
          setups[id] = JSON.parse(setup);
          known.set(id, setup);
        } catch {}
      }
    }
    // A placeholder that comes back gets its setup sent again.
    if (known.size > present.size) {
      for (const id of known.keys()) if (!present.has(id)) known.delete(id);
    }
    const json = JSON.stringify({ slots, vw: window.innerWidth });
    if (json !== last || Object.keys(setups).length > 0) {
      last = json;
      send(JSON.stringify({ slots, setups, vw: window.innerWidth }));
    }
    requestAnimationFrame(report);
  }

  function placeholder(id) {
    for (const element of document.querySelectorAll(SELECTOR)) {
      if (element.dataset.omfpWebView === id) return element;
    }
    return null;
  }

  window.__omfpWebViews = {
    // A widget's command for the view of placeholder `id`: "reload", "back", "forward", "focus" or "blur".
    command(id, command) {
      send(JSON.stringify({ command, id }));
    },
    // A widget's message `json` (its data as JSON) for the page of placeholder `id` (UI-687).
    post(id, json) {
      send(JSON.stringify({ post: json, id }));
    },
    // An editing command of omfp's menu for the page of placeholder `id` (UI-1007): "cut", "copy", "paste" or
    // "selectAll".
    edit(id, edit) {
      send(JSON.stringify({ edit, id }));
    },
    // The window's report: a right click in the page of `id` that the page left alone (UI-1007): `detail` says where
    // and on what. omfp's menu opens there; it bubbles from the placeholder to the window's listener.
    menu(id, detail) {
      placeholder(id)?.dispatchEvent(new CustomEvent("omfp-web-view-menu", { bubbles: true, detail }));
    },
    // The window's report: the view of `id` took (true) or lost (false) the keyboard focus (UI-688).
    focused(id, focused) {
      placeholder(id)?.dispatchEvent(new CustomEvent("omfp-web-view-focus", { detail: { focused } }));
    },
    // The window's report: the view of `id` shows `url` (`canGoBack`, `canGoForward`: booleans, or null unknown).
    navigated(id, url, canGoBack, canGoForward) {
      placeholder(id)?.dispatchEvent(
        new CustomEvent("omfp-web-view-navigate", { detail: { url, canGoBack, canGoForward } }),
      );
    },
    // The window's report: the view of `id` finished loading its page.
    loaded(id) {
      placeholder(id)?.dispatchEvent(new CustomEvent("omfp-web-view-load"));
    },
    // The window's report: the page of `id` asked for a new window on `url`, with a user's gesture or from a script
    // without one (UI-696); `popup`, when not null, is the token of the view made for it (UI-698).
    opened(id, url, userGesture, popup) {
      const detail = typeof popup === "string" ? { url, userGesture, popup } : { url, userGesture };
      placeholder(id)?.dispatchEvent(new CustomEvent("omfp-web-view-open", { detail }));
    },
    // The window's report: the page of `id` closed itself (`window.close()`), or the new window it adopts is gone
    // (UI-698).
    closed(id) {
      placeholder(id)?.dispatchEvent(new CustomEvent("omfp-web-view-close"));
    },
    // The window's report: the page of `id` posted `json` with `window.omfp.post` (UI-687).
    message(id, json) {
      let data;
      try {
        data = JSON.parse(json);
      } catch {
        return;
      }
      placeholder(id)?.dispatchEvent(new CustomEvent("omfp-web-view-message", { detail: { data } }));
    },
    // Shows the capture `src` (a data: URL) where the view was: the shown part of the placeholder `id`. Once it is on
    // screen (decoded, then two animation frames: the frame holding it reached the window), says so for `generation`,
    // and the window hides the view; a capture that does not decode says so too.
    freeze(id, generation, src) {
      const element = placeholder(id);
      if (element === null) return;
      let capture = element.querySelector(":scope > img[data-omfp-web-view-capture]");
      if (capture === null) {
        capture = document.createElement("img");
        capture.dataset.omfpWebViewCapture = "";
        capture.alt = "";
        element.append(capture);
      }
      const box = element.getBoundingClientRect();
      const rect = shown(element);
      // `cover` from the top left: a capture of another size (taken while the view was still being laid out) is cut,
      // never stretched.
      capture.style.cssText = `position:absolute;left:${rect.left - box.left}px;top:${rect.top - box.top}px;width:${rect.width}px;height:${rect.height}px;object-fit:cover;object-position:left top;pointer-events:none`;
      capture.src = src;
      const captured = () =>
        requestAnimationFrame(() =>
          requestAnimationFrame(() => send(JSON.stringify({ captured: id, generation }))),
        );
      capture.decode().then(captured, captured);
    },
    thaw(id) {
      placeholder(id)?.querySelector(":scope > img[data-omfp-web-view-capture]")?.remove();
    },
    // The window's report: the view of `id` does not open, for `reason` (UI-689). The placeholder says so, once.
    unavailable(id, reason) {
      const element = placeholder(id);
      if (element === null || element.querySelector(":scope > [data-omfp-web-view-unavailable]") !== null) return;
      const note = document.createElement("div");
      note.dataset.omfpWebViewUnavailable = "";
      note.style.cssText = "position:absolute;inset:0;overflow:auto;padding:1em;white-space:pre-wrap";
      note.textContent =
        "omfp did not open this page: a sandboxed web process did not start. omfp tries again when the page is shown " +
        "again, at most every 30 s.\n\n" +
        reason +
        "\n\nWebKit's sandbox needs unprivileged user namespaces (on Ubuntu: sudo sysctl " +
        "kernel.apparmor_restrict_unprivileged_userns=0). To open pages without it, at your own risk, start " +
        "omfp desktop with WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS=1.";
      element.append(note);
      element.dispatchEvent(new CustomEvent("omfp-web-view-unavailable", { detail: { reason } }));
    },
  };
  requestAnimationFrame(report);
})();"#;

/// The JavaScript that tells the page the view of placeholder `id` shows `url` (UI-685); `None` when unknown.
#[must_use]
pub fn navigated_call(
    id: &str,
    url: &str,
    can_go_back: Option<bool>,
    can_go_forward: Option<bool>,
) -> String {
    format!(
        "window.__omfpWebViews?.navigated({}, {}, {}, {})",
        serde_json::Value::from(id),
        serde_json::Value::from(url),
        serde_json::Value::from(can_go_back),
        serde_json::Value::from(can_go_forward),
    )
}

/// The JavaScript that tells the page the view of placeholder `id` finished loading (UI-685).
#[must_use]
pub fn loaded_call(id: &str) -> String {
    format!(
        "window.__omfpWebViews?.loaded({})",
        serde_json::Value::from(id)
    )
}

/// The JavaScript that tells the page the page of placeholder `id` asked for a new window on `url` (UI-696); `popup` is
/// the token of the view made for it, which a placeholder adopts (UI-698).
#[must_use]
pub fn opened_call(id: &str, url: &str, user_gesture: bool, popup: Option<&str>) -> String {
    format!(
        "window.__omfpWebViews?.opened({}, {}, {user_gesture}, {})",
        serde_json::Value::from(id),
        serde_json::Value::from(url),
        serde_json::Value::from(popup)
    )
}

/// The JavaScript that tells the page the page of placeholder `id` closed (UI-698): it called `window.close()`, or the
/// new window the placeholder adopts is gone.
#[must_use]
pub fn closed_call(id: &str) -> String {
    format!(
        "window.__omfpWebViews?.closed({})",
        serde_json::Value::from(id)
    )
}

/// How long the view of a page's new window waits for a placeholder to adopt it (UI-698) before it closes: the opener
/// then sees it closed.
pub const POPUP_WAIT: Duration = Duration::from_secs(10);

/// The JavaScript that drops the capture of placeholder `id`.
#[must_use]
pub fn thaw_call(id: &str) -> String {
    format!(
        "window.__omfpWebViews?.thaw({})",
        serde_json::Value::from(id)
    )
}

/// The JavaScript that tells the page the view of placeholder `id` does not open, for `reason` (UI-689).
#[must_use]
pub fn unavailable_call(id: &str, reason: &str) -> String {
    format!(
        "window.__omfpWebViews?.unavailable({}, {})",
        serde_json::Value::from(id),
        serde_json::Value::from(reason)
    )
}

/// The JavaScript that shows the capture `src` of freeze `generation` in placeholder `id`.
#[must_use]
pub fn freeze_call(id: &str, generation: u64, src: &str) -> String {
    format!(
        "window.__omfpWebViews?.freeze({}, {generation}, {})",
        serde_json::Value::from(id),
        serde_json::Value::from(src)
    )
}

/// How long a frozen view waits at most for its page to show the capture before it hides anyway: omfp's UI must come
/// on top even when the page is busy.
pub const CAPTURE_TIMEOUT: Duration = Duration::from_millis(250);

/// The native views of one platform.
pub trait Engine {
    type View;
    /// A new view of placeholder `id` loading `url` with `setup` (UI-687), hidden until placed; `key` signs the
    /// widget's messages to its page ([`channel_script`]). `None` when none can be made.
    fn open(&mut self, id: &str, url: &str, setup: &Setup, key: &str) -> Option<Self::View>;
    /// Loads `url` in `view`.
    fn load(&self, view: &Self::View, url: &str);
    /// The page `view` shows now.
    fn current(&self, view: &Self::View) -> Option<String>;
    fn place(&self, view: &Self::View, at: Placement);
    fn show(&self, view: &Self::View);
    fn hide(&self, view: &Self::View);
    /// Starts hiding `view` behind a capture of it in placeholder `id` where the engine can take one ([`freeze_call`]),
    /// unless `frozen` no longer holds `generation` by then: the view hides once the page says the capture shows
    /// ([`Views::captured`]), at the latest [`CAPTURE_TIMEOUT`] after the capture went to the page, at once without
    /// a capture.
    fn freeze(&self, view: &Self::View, id: &str, frozen: &Arc<AtomicU64>, generation: u64);
    /// Drops the capture of placeholder `id`.
    fn thaw(&self, id: &str);
    fn act(&self, view: &Self::View, command: Command);
    /// Gives `view` the keyboard focus (UI-688).
    fn focus(&self, view: &Self::View);
    /// Gives the keyboard focus to the window's page (UI-688).
    fn blur(&self, view: &Self::View);
    /// Whether `view` has the keyboard focus (UI-688).
    fn focused(&self, view: &Self::View) -> bool;
    /// Runs `js` in the top frame of `view`'s page.
    fn run(&self, view: &Self::View, js: &str);
    fn close(&self, view: Self::View);
    /// The view of the new window a page opened (UI-698), waiting under `token`, for placeholder `id`, with the key of
    /// its page's channel (its opener's: such a page shares its opener's scripts and channel); `None` when no view
    /// waits under `token` (adopted already, closed, or never made).
    fn adopt(&mut self, token: &str, id: &str) -> Option<(Self::View, String)>;
    /// Tells the page that the page of placeholder `id` closed (UI-698).
    fn closed(&self, id: &str);
}

/// One placeholder's view.
#[derive(Debug)]
struct Native<V> {
    view: V,
    /// The page the placeholder asked for last.
    url: String,
    /// The setup the view was made with, or, for a view a page opened, the placeholder's when it adopted it.
    setup: Setup,
    /// The key of the view's channel: what the widget posts its page is signed with it (UI-687).
    key: String,
    /// Whether the view shows (placed, neither hidden nor frozen): only then does it take the keyboard focus.
    shown: bool,
    /// The generation of the freeze hiding the view behind its capture (or about to, its capture still coming); 0 while
    /// it is not frozen. The engine's callbacks read it: a freeze that ended or gave way to another changes nothing.
    frozen: Arc<AtomicU64>,
}

/// The window's native views, one per placeholder the page reports.
pub struct Views<E: Engine> {
    engine: E,
    /// The daemon's origin: its own pages never show in a view (UI-684).
    origin: String,
    natives: HashMap<String, Native<E::View>>,
    /// Each placeholder's setup, as the page last sent it (UI-687).
    setups: HashMap<String, Setup>,
    /// The generation of the last freeze, of any view.
    freezes: u64,
    /// The placeholders told that the new window they would adopt is gone (UI-698): told once.
    orphans: HashSet<String>,
}

impl<E: Engine> std::fmt::Debug for Views<E> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Views")
            .field("origin", &self.origin)
            .field("placeholders", &self.natives.keys().collect::<Vec<_>>())
            .finish_non_exhaustive()
    }
}

impl<E: Engine> Views<E> {
    #[must_use]
    pub fn new(engine: E, origin: String) -> Self {
        Self {
            engine,
            origin,
            natives: HashMap::new(),
            setups: HashMap::new(),
            freezes: 0,
            orphans: HashSet::new(),
        }
    }

    #[cfg(any(target_os = "macos", test))]
    #[must_use]
    pub fn engine(&self) -> &E {
        &self.engine
    }

    /// Brings the views in line with the page's placeholders `slots` and their new `setups` at the page zoom `zoom`
    /// (UI-683): a view per placeholder of a page [`shows`] lets through, closed with its placeholder and made anew
    /// when its setup changes (UI-687); placed over the part that shows, hidden while none does, frozen while covered.
    /// A placeholder asking for the page its view already went to (a widget following `onNavigate`) loads nothing.
    /// A placeholder with a `popup` token adopts the view of that new window instead of making one, loading nothing;
    /// when none waits under it, it opens its URL as usual, or, on `about:blank`, hears that the window closed (UI-698).
    pub fn sync(&mut self, slots: &[Slot], setups: Vec<(String, Setup)>, zoom: f64) {
        self.setups.extend(setups);
        self.setups
            .retain(|id, _| slots.iter().any(|slot| &slot.id == id));
        self.orphans
            .retain(|id| slots.iter().any(|slot| &slot.id == id));
        let gone: Vec<String> = self
            .natives
            .iter()
            .filter(|(id, native)| {
                self.setups
                    .get(*id)
                    .is_some_and(|setup| *setup != native.setup)
                    || !slots
                        .iter()
                        .any(|slot| &slot.id == *id && wanted(slot, &self.origin))
            })
            .map(|(id, _)| id.clone())
            .collect();
        for id in gone {
            if let Some(native) = self.natives.remove(&id) {
                self.release(&native.view);
                if native.frozen.swap(0, Ordering::SeqCst) != 0 {
                    self.engine.thaw(&id);
                }
                self.engine.close(native.view);
            }
        }
        for slot in slots {
            if !wanted(slot, &self.origin) {
                continue;
            }
            if !self.natives.contains_key(&slot.id) {
                let Some(native) = self.make(slot) else {
                    continue;
                };
                self.natives.insert(slot.id.clone(), native);
            }
            let Some(native) = self.natives.get_mut(&slot.id) else {
                continue;
            };
            if native.url != slot.url {
                if self.engine.current(&native.view).as_deref() != Some(slot.url.as_str()) {
                    self.engine.load(&native.view, &slot.url);
                }
                native.url.clone_from(&slot.url);
            }
            let Some(place) = placement(slot, zoom) else {
                native.shown = false;
                if self.engine.focused(&native.view) {
                    self.engine.blur(&native.view);
                }
                self.engine.hide(&native.view);
                if native.frozen.swap(0, Ordering::SeqCst) != 0 {
                    self.engine.thaw(&slot.id);
                }
                continue;
            };
            self.engine.place(&native.view, place);
            if slot.covered {
                native.shown = false;
                if native.frozen.load(Ordering::SeqCst) == 0 {
                    self.freezes += 1;
                    native.frozen.store(self.freezes, Ordering::SeqCst);
                    if self.engine.focused(&native.view) {
                        self.engine.blur(&native.view);
                    }
                    self.engine
                        .freeze(&native.view, &slot.id, &native.frozen, self.freezes);
                }
            } else {
                native.shown = true;
                self.engine.show(&native.view);
                if native.frozen.swap(0, Ordering::SeqCst) != 0 {
                    self.engine.thaw(&slot.id);
                }
            }
        }
    }

    /// The page shows the capture of freeze `generation` of placeholder `id`: its view hides, if that freeze still
    /// holds it.
    pub fn captured(&self, id: &str, generation: u64) {
        if let Some(native) = self.natives.get(id)
            && generation != 0
            && native.frozen.load(Ordering::SeqCst) == generation
        {
            self.engine.hide(&native.view);
        }
    }

    /// Runs a widget's `command` on the view of placeholder `id` (UI-685); nothing for an unknown placeholder.
    pub fn command(&self, id: &str, command: Command) {
        if let Some(native) = self.natives.get(id) {
            self.engine.act(&native.view, command);
        }
    }

    /// Gives the view of placeholder `id` the keyboard focus (`focus`), only while it shows, or gives the focus back
    /// to the window's page if the view has it (UI-688); nothing for an unknown placeholder.
    pub fn focus(&self, id: &str, focus: bool) {
        let Some(native) = self.natives.get(id) else {
            return;
        };
        if focus && native.shown {
            self.engine.focus(&native.view);
        } else if !focus {
            self.release(&native.view);
        }
    }

    /// Hands the page of placeholder `id` the widget's message `json` (UI-687): only a page with a channel (its widget
    /// listens to it, so the page has `window.omfp`), and only up to [`MAX_PAGE_MESSAGE`].
    pub fn post(&self, id: &str, json: &str) {
        if let Some(native) = self.natives.get(id)
            && native.setup.channel
            && json.len() <= MAX_PAGE_MESSAGE
        {
            self.engine
                .run(&native.view, &deliver_call(&native.key, json));
        }
    }

    /// The view of placeholder `id`, for what only Linux does with it: the editing commands of omfp's menu (UI-1007).
    #[cfg(target_os = "linux")]
    #[must_use]
    pub fn view(&self, id: &str) -> Option<&E::View> {
        self.natives.get(id).map(|native| &native.view)
    }

    /// Gives the keyboard focus back to the window's page if `view` has it.
    fn release(&self, view: &E::View) {
        if self.engine.focused(view) {
            self.engine.blur(view);
        }
    }

    /// The view of placeholder `slot`, with its setup as the page last sent it (UI-687): the view of a page's new window
    /// it adopts, else a new one on its URL when [`shows`] lets it through; `None` when none can be made, or when the
    /// placeholder waits on `about:blank` for a window that is gone, which it hears once (UI-698).
    fn make(&mut self, slot: &Slot) -> Option<Native<E::View>> {
        let setup = self.setups.get(&slot.id).cloned().unwrap_or_default();
        let adopted = slot
            .popup
            .as_deref()
            .and_then(|token| self.engine.adopt(token, &slot.id));
        let (view, key) = match adopted {
            Some(adopted) => adopted,
            None if Url::parse(&slot.url).is_ok_and(|url| shows(&url, &self.origin)) => {
                let key = super::page_nonce();
                let view = self.engine.open(&slot.id, &slot.url, &setup, &key)?;
                (view, key)
            }
            None => {
                if self.orphans.insert(slot.id.clone()) {
                    self.engine.closed(&slot.id);
                }
                return None;
            }
        };
        Some(Native {
            view,
            url: slot.url.clone(),
            setup,
            key,
            shown: false,
            frozen: Arc::default(),
        })
    }
}

#[cfg(test)]
mod tests {
    use std::cell::RefCell;

    use super::*;

    fn slot(x: f64, y: f64, width: f64, height: f64) -> Slot {
        Slot {
            id: "a".to_owned(),
            url: "https://example.com/".to_owned(),
            popup: None,
            x,
            y,
            width,
            height,
            visible: true,
            covered: false,
        }
    }

    /// An engine that records what the views ask of it; a view is its number and its page.
    #[derive(Debug, Default)]
    struct Fake {
        calls: RefCell<Vec<String>>,
        opened: usize,
        /// The page every view went to by itself (a link followed), by view number.
        current: RefCell<HashMap<usize, String>>,
        /// The view with the keyboard focus, if any.
        focus: RefCell<Option<usize>>,
        /// The views of new windows pages opened, waiting for a placeholder: by token, the view and its channel's key.
        popups: RefCell<HashMap<String, (usize, String)>>,
    }

    impl Fake {
        fn take(&self) -> Vec<String> {
            self.calls.take()
        }
        fn log(&self, call: String) {
            self.calls.borrow_mut().push(call);
        }
    }

    impl Engine for Fake {
        type View = usize;
        fn open(&mut self, id: &str, url: &str, setup: &Setup, _: &str) -> Option<usize> {
            self.opened += 1;
            self.log(format!(
                "open {} {id} {url} {:?} {}",
                self.opened, setup.scripts, setup.channel
            ));
            Some(self.opened)
        }
        fn load(&self, view: &usize, url: &str) {
            self.log(format!("load {view} {url}"));
        }
        fn current(&self, view: &usize) -> Option<String> {
            self.current.borrow().get(view).cloned()
        }
        fn place(&self, view: &usize, at: Placement) {
            self.log(format!(
                "place {view} {},{} {}x{}",
                at.x, at.y, at.width, at.height
            ));
        }
        fn show(&self, view: &usize) {
            self.log(format!("show {view}"));
        }
        fn hide(&self, view: &usize) {
            self.log(format!("hide {view}"));
        }
        fn freeze(&self, view: &usize, id: &str, _: &Arc<AtomicU64>, generation: u64) {
            self.log(format!("freeze {view} {id} #{generation}"));
        }
        fn thaw(&self, id: &str) {
            self.log(format!("thaw {id}"));
        }
        fn act(&self, view: &usize, command: Command) {
            self.log(format!("act {view} {command:?}"));
        }
        fn focus(&self, view: &usize) {
            self.log(format!("focus {view}"));
            self.focus.replace(Some(*view));
        }
        fn blur(&self, view: &usize) {
            self.log(format!("blur {view}"));
            self.focus.replace(None);
        }
        fn focused(&self, view: &usize) -> bool {
            *self.focus.borrow() == Some(*view)
        }
        fn run(&self, view: &usize, js: &str) {
            self.log(format!("run {view} {js}"));
        }
        fn close(&self, view: usize) {
            self.log(format!("close {view}"));
        }
        fn adopt(&mut self, token: &str, id: &str) -> Option<(usize, String)> {
            let adopted = self.popups.borrow_mut().remove(token);
            if let Some((view, _)) = &adopted {
                self.log(format!("adopt {view} {token} {id}"));
            }
            adopted
        }
        fn closed(&self, id: &str) {
            self.log(format!("closed {id}"));
        }
    }

    fn views() -> Views<Fake> {
        Views::new(Fake::default(), "http://127.0.0.1:7420".to_owned())
    }

    // spec: UI-698
    #[test]
    fn a_placeholder_adopts_a_pages_new_window_once_and_hears_when_it_is_gone() {
        let mut views = views();
        views
            .engine()
            .popups
            .borrow_mut()
            .insert("t1".to_owned(), (7, "opener-key".to_owned()));
        // The page reports the placeholder with its token; the widget gives it the window's first address.
        let Some(Message::Slots { slots, .. }) = parse_message(
            r#"{"slots":[{"id":"b","url":"about:blank","popup":"t1","x":0,"y":0,"w":100,"h":100,"visible":true,"covered":false}]}"#,
        ) else {
            panic!("not a slots message");
        };
        let mut b = slots[0].clone();
        assert_eq!(b.popup.as_deref(), Some("t1"));
        let channel = Setup {
            scripts: Vec::new(),
            channel: true,
            windows: true,
        };
        views.sync(
            std::slice::from_ref(&b),
            vec![("b".to_owned(), channel)],
            1.0,
        );
        // Adopted as it is: nothing loads, the opener's page goes on driving it.
        assert_eq!(
            views.engine().take(),
            ["adopt 7 t1 b", "place 7 0,0 100x100", "show 7"]
        );
        // The widget follows where the page went: nothing loads either.
        views
            .engine()
            .current
            .borrow_mut()
            .insert(7, "https://github.com/login".to_owned());
        b.url = "https://github.com/login".to_owned();
        views.sync(std::slice::from_ref(&b), Vec::new(), 1.0);
        assert_eq!(views.engine().take(), ["place 7 0,0 100x100", "show 7"]);
        // Its page has its opener's channel: the widget's messages are signed with the opener's key.
        views.post("b", "1");
        assert_eq!(
            views.engine().take(),
            [r#"run 7 window.omfp?.deliver?.("opener-key", "1")"#]
        );
        // A token taken already: a blank placeholder hears once that the window is gone, until it goes and comes back;
        // one with a page opens it as usual.
        let c = Slot {
            id: "c".to_owned(),
            url: "about:blank".to_owned(),
            popup: Some("t1".to_owned()),
            ..slot(0.0, 0.0, 100.0, 100.0)
        };
        let d = Slot {
            id: "d".to_owned(),
            popup: Some("unknown".to_owned()),
            ..slot(0.0, 0.0, 100.0, 100.0)
        };
        views.sync(&[b.clone(), c.clone(), d.clone()], Vec::new(), 1.0);
        views.sync(&[b.clone(), c.clone(), d.clone()], Vec::new(), 1.0);
        let calls = views.engine().take();
        assert_eq!(
            calls
                .iter()
                .filter(|call| !call.starts_with("place") && !call.starts_with("show"))
                .collect::<Vec<_>>(),
            ["closed c", "open 1 d https://example.com/ [] false"]
        );
        views.sync(&[b.clone()], Vec::new(), 1.0);
        views.engine().take();
        views.sync(&[b.clone(), c], Vec::new(), 1.0);
        assert_eq!(
            views.engine().take(),
            ["place 7 0,0 100x100", "show 7", "closed c"]
        );
        // Without a token a blank placeholder gets no view and hears nothing.
        let blank = Slot {
            id: "e".to_owned(),
            url: "about:blank".to_owned(),
            ..slot(0.0, 0.0, 100.0, 100.0)
        };
        views.sync(&[blank], Vec::new(), 1.0);
        assert_eq!(views.engine().take(), ["close 7"]);
        assert_eq!(
            opened_call("a", "about:blank", true, Some("t1")),
            r#"window.__omfpWebViews?.opened("a", "about:blank", true, "t1")"#
        );
        assert_eq!(
            opened_call("a", "https://example.com/", false, None),
            r#"window.__omfpWebViews?.opened("a", "https://example.com/", false, null)"#
        );
        assert_eq!(closed_call("a"), r#"window.__omfpWebViews?.closed("a")"#);
    }

    // spec: UI-687, UI-698
    #[test]
    fn on_linux_a_pages_posts_carry_its_views_route_once_the_window_activated_it() {
        assert_eq!(
            routed(r#"r1 {"go":"a b"}"#),
            Some(("r1", r#"{"go":"a b"}"#))
        );
        assert_eq!(routed("unrouted"), None);
        assert_eq!(routed(" 1"), None);
        assert_eq!(
            activate_call("k", "r1"),
            r#"window.omfp?.activate?.("k", "r1")"#
        );
    }

    // spec: UI-687, UI-688
    #[test]
    fn the_page_posts_focus_blur_and_the_widgets_messages_for_a_view() {
        let focus =
            |command: &str| parse_message(&format!(r#"{{"command":"{command}","id":"r1"}}"#));
        assert_eq!(
            focus("focus"),
            Some(Message::Focus {
                id: "r1".to_owned(),
                focus: true
            })
        );
        assert_eq!(
            focus("blur"),
            Some(Message::Focus {
                id: "r1".to_owned(),
                focus: false
            })
        );
        assert_eq!(parse_message(r#"{"command":"focus"}"#), None);
        assert_eq!(
            parse_message(r#"{"post":"{\"go\":\"https://example.com/\"}","id":"r1"}"#),
            Some(Message::Post {
                id: "r1".to_owned(),
                json: r#"{"go":"https://example.com/"}"#.to_owned()
            })
        );
        // The widget's data travels as JSON text: anything else, or no placeholder, is no message.
        assert_eq!(parse_message(r#"{"post":{"go":1},"id":"r1"}"#), None);
        assert_eq!(parse_message(r#"{"post":"1"}"#), None);
        // macOS: the view's page says when it took or lost the focus.
        let page = |value: &str| {
            page_post(
                &Url::parse_with_params(&format!("{MESSAGE_SCHEME}:"), [("f", value)])
                    .expect("a URL"),
            )
        };
        assert_eq!(page("1"), Some(PagePost::Focus(true)));
        assert_eq!(page("0"), Some(PagePost::Focus(false)));
    }

    // spec: UI-688
    #[test]
    fn a_view_takes_the_keys_only_while_shown_and_gives_them_back_covered_hidden_or_closed() {
        let mut views = views();
        let mut a = slot(0.0, 0.0, 100.0, 100.0);
        views.sync(std::slice::from_ref(&a), Vec::new(), 1.0);
        views.engine().take();
        // Blurring a view without the focus leaves the focus where it is (another view, the window's page).
        views.focus("a", false);
        views.focus("a", true);
        views.focus("unknown", true);
        assert_eq!(views.engine().take(), ["focus 1"]);
        views.focus("a", false);
        assert_eq!(views.engine().take(), ["blur 1"]);
        // Covered: the focus goes back to the page before the view hides, and the view does not take it while frozen;
        // uncovered, it does not take it back by itself.
        views.focus("a", true);
        a.covered = true;
        views.sync(std::slice::from_ref(&a), Vec::new(), 1.0);
        views.focus("a", true);
        a.covered = false;
        views.sync(std::slice::from_ref(&a), Vec::new(), 1.0);
        assert_eq!(
            views.engine().take(),
            [
                "focus 1",
                "place 1 0,0 100x100",
                "blur 1",
                "freeze 1 a #1",
                "place 1 0,0 100x100",
                "show 1",
                "thaw a"
            ]
        );
        // Hidden (another tab), then gone.
        views.focus("a", true);
        a.visible = false;
        views.sync(std::slice::from_ref(&a), Vec::new(), 1.0);
        views.focus("a", true);
        assert_eq!(views.engine().take(), ["focus 1", "blur 1", "hide 1"]);
        a.visible = true;
        views.sync(std::slice::from_ref(&a), Vec::new(), 1.0);
        views.focus("a", true);
        views.engine().take();
        views.sync(&[], Vec::new(), 1.0);
        assert_eq!(views.engine().take(), ["blur 1", "close 1"]);
    }

    // spec: UI-687
    #[test]
    fn a_widgets_message_reaches_only_a_page_with_a_channel_signed_with_its_views_key() {
        let mut views = views();
        let channel = Setup {
            scripts: Vec::new(),
            channel: true,
            windows: false,
        };
        let b = Slot {
            id: "b".to_owned(),
            ..slot(0.0, 0.0, 100.0, 100.0)
        };
        views.sync(
            &[slot(0.0, 0.0, 100.0, 100.0), b],
            vec![("a".to_owned(), channel)],
            1.0,
        );
        views.engine().take();
        let key = views.natives["a"].key.clone();
        assert_eq!(key.len(), 32);
        assert_ne!(key, views.natives["b"].key);
        views.post("a", r#"{"go":1}"#);
        // Without `onMessage` the page has no `window.omfp`: whatever defines one there gets nothing.
        views.post("b", "1");
        views.post("a", &format!("\"{}\"", "x".repeat(MAX_PAGE_MESSAGE)));
        views.post("unknown", "1");
        let view = views.natives["a"].view;
        assert_eq!(
            views.engine().take(),
            [format!(
                r#"run {view} window.omfp?.deliver?.("{key}", "{{\"go\":1}}")"#
            )]
        );
        // The page's channel script checks that key.
        let script = channel_script(Transport::Handler, &key);
        assert!(
            script.contains(&format!("const KEY = \"{key}\";")),
            "{script}"
        );
    }

    // spec: UI-683
    #[test]
    fn a_view_covers_the_shown_part_of_its_placeholder_at_the_page_zoom() {
        assert_eq!(
            placement(&slot(320.0, 80.0, 900.0, 740.0), 1.0),
            Some(Placement {
                x: 320,
                y: 80,
                width: 900,
                height: 740
            })
        );
        // Zoomed to 125 %: a CSS pixel is 1.25 logical pixels, and the edges round alike so neighbours never overlap.
        assert_eq!(
            placement(&slot(10.4, 20.2, 100.3, 50.5), 1.25),
            Some(Placement {
                x: 13,
                y: 25,
                width: 125,
                height: 63
            })
        );
    }

    // spec: UI-683
    #[test]
    fn a_view_hides_while_its_placeholder_does_not_show() {
        let hidden = Slot {
            visible: false,
            ..slot(0.0, 0.0, 400.0, 300.0)
        };
        assert_eq!(placement(&hidden, 1.0), None);
        assert_eq!(placement(&slot(0.0, 0.0, 0.0, 300.0), 1.0), None);
        assert_eq!(placement(&slot(0.0, 0.0, 400.0, 300.0), 0.0), None);
    }

    // spec: UI-683, UI-685, UI-687, UI-696
    #[test]
    fn the_page_posts_its_placeholders_setups_and_commands_as_json() {
        let report = r#"{"slots":[
            {"id":"r1","url":"https://accounts.google.com/","x":320,"y":80.5,"w":900,"h":740,"visible":true,"covered":true},
            {"id":"broken","url":"https://example.com/"},
            "nothing"
        ],"setups":{"r1":{"scripts":["window.omfp.post(1)"],"channel":true},"bad":{"scripts":[3],"channel":true},
        "w":{"scripts":[],"channel":false,"windows":true},"badw":{"scripts":[],"channel":false,"windows":1}},
        "vw":1280}"#;
        assert_eq!(
            parse_message(report),
            Some(Message::Slots {
                slots: vec![Slot {
                    id: "r1".to_owned(),
                    url: "https://accounts.google.com/".to_owned(),
                    x: 320.0,
                    y: 80.5,
                    width: 900.0,
                    height: 740.0,
                    visible: true,
                    covered: true,
                    popup: None,
                }],
                setups: vec![
                    (
                        "r1".to_owned(),
                        Setup {
                            scripts: vec!["window.omfp.post(1)".to_owned()],
                            channel: true,
                            windows: false,
                        }
                    ),
                    (
                        "w".to_owned(),
                        Setup {
                            scripts: Vec::new(),
                            channel: false,
                            windows: true,
                        }
                    )
                ],
                viewport_width: 1280.0,
            })
        );
        assert_eq!(
            parse_message(r#"{"command":"back","id":"r1"}"#),
            Some(Message::Command {
                id: "r1".to_owned(),
                command: Command::Back
            })
        );
        assert_eq!(parse_message(r#"{"command":"print","id":"r1"}"#), None);
        assert_eq!(parse_message("not json"), None);
    }

    // spec: UI-1007
    #[test]
    fn the_page_hears_of_a_right_click_in_a_view_and_posts_its_menus_editing_commands() {
        let call = menu_call(
            "r1",
            &MenuAt {
                x: 10.5,
                y: 20.0,
                link: Some("https://example.com/".to_owned()),
                image: None,
                editable: false,
                selection: true,
                can_go_back: true,
                can_go_forward: false,
            },
        );
        let detail = call
            .strip_prefix(r#"window.__omfpWebViews?.menu("r1", "#)
            .and_then(|rest| rest.strip_suffix(')'))
            .unwrap();
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(detail).unwrap(),
            serde_json::json!({
                "x": 10.5, "y": 20.0, "link": "https://example.com/", "image": null, "editable": false,
                "selection": true, "canGoBack": true, "canGoForward": false
            })
        );
        for (name, edit) in [
            ("cut", Edit::Cut),
            ("copy", Edit::Copy),
            ("paste", Edit::Paste),
            ("selectAll", Edit::SelectAll),
        ] {
            assert_eq!(
                parse_message(&format!(r#"{{"edit":"{name}","id":"r1"}}"#)),
                Some(Message::Edit {
                    id: "r1".to_owned(),
                    edit
                })
            );
        }
        assert_eq!(parse_message(r#"{"edit":"print","id":"r1"}"#), None);
        assert_eq!(parse_message(r#"{"edit":"copy"}"#), None);
    }

    // spec: UI-686
    #[test]
    fn on_macos_the_page_posts_through_frames_signed_with_the_windows_nonce() {
        let message = r#"{"command":"reload","id":"r1"}"#;
        let url = |nonce: &str| {
            Url::parse_with_params(&format!("{SCHEME}:"), [("n", nonce), ("m", message)])
                .expect("a URL")
        };
        assert_eq!(
            posted(&url("secret"), "secret"),
            Some(Message::Command {
                id: "r1".to_owned(),
                command: Command::Reload
            })
        );
        assert_eq!(posted(&url("guess"), "secret"), None);
        assert_eq!(
            posted(
                &Url::parse("https://example.com/?n=secret").expect("a URL"),
                "secret"
            ),
            None
        );
    }

    // spec: UI-684
    #[test]
    fn a_view_shows_only_web_pages_off_the_daemon() {
        let origin = "http://127.0.0.1:7420";
        let shown = |url: &str| shows(&Url::parse(url).expect("a URL"), origin);
        assert!(shown("https://accounts.google.com/"));
        assert!(shown("http://localhost:5173/"));
        assert!(!shown("http://127.0.0.1:7420/#token=secret"));
        assert!(!shown("file:///etc/passwd"));
        assert!(!shown("mailto:someone@example.com"));
        assert!(!shown("about:blank"));
        // What its page and frames may go on to load: never the daemon, never another scheme.
        let loads = |url: &str| view_loads(&Url::parse(url).expect("a URL"), origin);
        assert!(loads("https://www.youtube.com/watch?v=1"));
        assert!(loads("about:blank"));
        assert!(loads("blob:https://www.youtube.com/1234"));
        assert!(!loads("http://127.0.0.1:7420/#token=secret"));
        assert!(!loads("file:///etc/passwd"));
        assert!(!loads("omfp-web-views:?n=x"));
    }

    // spec: UI-682, UI-683
    #[test]
    fn a_placeholder_gets_one_view_placed_frozen_while_covered_and_closed_with_it() {
        let mut views = views();
        let mut a = slot(10.0, 20.0, 300.0, 200.0);
        views.sync(std::slice::from_ref(&a), Vec::new(), 1.0);
        assert_eq!(
            views.engine().take(),
            [
                "open 1 a https://example.com/ [] false",
                "place 1 10,20 300x200",
                "show 1"
            ]
        );
        a.covered = true;
        views.sync(std::slice::from_ref(&a), Vec::new(), 1.0);
        views.sync(std::slice::from_ref(&a), Vec::new(), 1.0);
        assert_eq!(
            views.engine().take(),
            [
                "place 1 10,20 300x200",
                "freeze 1 a #1",
                "place 1 10,20 300x200"
            ]
        );
        a.covered = false;
        views.sync(std::slice::from_ref(&a), Vec::new(), 1.0);
        assert_eq!(
            views.engine().take(),
            ["place 1 10,20 300x200", "show 1", "thaw a"]
        );
        a.visible = false;
        views.sync(std::slice::from_ref(&a), Vec::new(), 1.0);
        assert_eq!(views.engine().take(), ["hide 1"]);
        views.sync(&[], Vec::new(), 1.0);
        assert_eq!(views.engine().take(), ["close 1"]);
    }

    // spec: UI-683
    #[test]
    fn a_frozen_view_hides_once_the_page_shows_its_capture_and_only_for_that_freeze() {
        let mut views = views();
        let mut a = slot(10.0, 20.0, 300.0, 200.0);
        views.sync(std::slice::from_ref(&a), Vec::new(), 1.0);
        a.covered = true;
        views.sync(std::slice::from_ref(&a), Vec::new(), 1.0);
        views.engine().take();
        // The page's word, as it posts it.
        let Some(Message::Captured { id, generation }) =
            parse_message(r#"{"captured":"a","generation":1}"#)
        else {
            panic!("not a capture message");
        };
        assert_eq!((id.as_str(), generation), ("a", 1));
        // Before the page shows the capture the view stays: what covers it waits, the place never shows empty.
        assert_eq!(views.engine().take(), Vec::<String>::new());
        views.captured("a", 2);
        views.captured("b", 1);
        assert_eq!(views.engine().take(), Vec::<String>::new());
        views.captured(&id, generation);
        assert_eq!(views.engine().take(), ["hide 1"]);
        // A capture of a freeze that ended (uncovered, covered again) hides nothing: the new freeze waits for its own.
        a.covered = false;
        views.sync(std::slice::from_ref(&a), Vec::new(), 1.0);
        a.covered = true;
        views.sync(std::slice::from_ref(&a), Vec::new(), 1.0);
        views.engine().take();
        views.captured("a", 1);
        assert_eq!(views.engine().take(), Vec::<String>::new());
        views.captured("a", 2);
        assert_eq!(views.engine().take(), ["hide 1"]);
        // Uncovered before its capture shows: a late word changes nothing.
        a.covered = false;
        views.sync(std::slice::from_ref(&a), Vec::new(), 1.0);
        views.engine().take();
        views.captured("a", 2);
        assert_eq!(views.engine().take(), Vec::<String>::new());
    }

    // spec: UI-687
    #[test]
    fn a_view_opens_with_its_setup_and_is_made_anew_when_the_setup_changes() {
        let mut views = views();
        let a = slot(0.0, 0.0, 100.0, 100.0);
        let setup = |script: &str| {
            vec![(
                "a".to_owned(),
                Setup {
                    scripts: vec![script.to_owned()],
                    channel: true,
                    windows: false,
                },
            )]
        };
        views.sync(std::slice::from_ref(&a), setup("one()"), 1.0);
        assert_eq!(
            views.engine().take()[0],
            r#"open 1 a https://example.com/ ["one()"] true"#
        );
        // The page sends a setup only when it changed: nothing new keeps the view.
        views.sync(std::slice::from_ref(&a), Vec::new(), 1.0);
        assert_eq!(views.engine().take(), ["place 1 0,0 100x100", "show 1"]);
        views.sync(std::slice::from_ref(&a), setup("two()"), 1.0);
        assert_eq!(
            views.engine().take()[..2],
            ["close 1", r#"open 2 a https://example.com/ ["two()"] true"#]
        );
        // Gone and back: the page sends its setup again, and the old one is forgotten meanwhile.
        views.sync(&[], Vec::new(), 1.0);
        views.engine().take();
        views.sync(std::slice::from_ref(&a), Vec::new(), 1.0);
        assert_eq!(
            views.engine().take()[0],
            "open 3 a https://example.com/ [] false"
        );
    }

    // spec: UI-684, UI-685
    #[test]
    fn a_new_url_loads_unless_the_view_already_went_there_and_the_daemons_pages_never_show() {
        let mut views = views();
        let mut a = slot(0.0, 0.0, 100.0, 100.0);
        views.sync(std::slice::from_ref(&a), Vec::new(), 1.0);
        views.engine().take();
        a.url = "https://example.com/next".to_owned();
        views.sync(std::slice::from_ref(&a), Vec::new(), 1.0);
        assert_eq!(views.engine().take()[0], "load 1 https://example.com/next");
        // The page followed a link, and the widget passes the address it heard back as its url.
        views
            .engine()
            .current
            .borrow_mut()
            .insert(1, "https://example.com/followed".to_owned());
        a.url = "https://example.com/followed".to_owned();
        views.sync(std::slice::from_ref(&a), Vec::new(), 1.0);
        assert_eq!(views.engine().take(), ["place 1 0,0 100x100", "show 1"]);
        a.url = "http://127.0.0.1:7420/#token=secret".to_owned();
        views.sync(std::slice::from_ref(&a), Vec::new(), 1.0);
        assert_eq!(views.engine().take(), ["close 1"]);
    }

    // spec: UI-685
    #[test]
    fn a_widgets_command_reaches_its_view() {
        let mut views = views();
        views.sync(&[slot(0.0, 0.0, 100.0, 100.0)], Vec::new(), 1.0);
        views.engine().take();
        views.command("a", Command::Back);
        views.command("unknown", Command::Reload);
        assert_eq!(views.engine().take(), ["act 1 Back"]);
    }

    // spec: UI-685, UI-687
    #[test]
    fn on_macos_a_page_posts_its_messages_and_addresses_through_frame_navigations() {
        let json = r#"{"text":"a & b = c?"}"#;
        let post = |key: &str, value: &str| {
            page_post(
                &Url::parse_with_params(&format!("{MESSAGE_SCHEME}:"), [(key, value)])
                    .expect("a URL"),
            )
        };
        assert_eq!(post("m", json), Some(PagePost::Message(json.to_owned())));
        assert_eq!(
            post("u", "https://example.com/next#a"),
            Some(PagePost::Location("https://example.com/next#a".to_owned()))
        );
        assert_eq!(post("x", "1"), None);
        let other = Url::parse_with_params("https://example.com/", [("m", json)]).expect("a URL");
        assert_eq!(page_post(&other), None);
    }
}
