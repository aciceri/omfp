//! The Linux engine of the native web views (UI-682..UI-685, UI-687, UI-688): `WebKitGTK` views in a `gtk::Overlay`
//! holding the window's page. The page posts through a script message handler (UI-283's channel); each view reports
//! where it went as its `uri` changes, when it finished loading and when it became or stopped being the window's focus
//! widget (`is-focus`: where the keys go, whether or not the window is active), and its capture (a snapshot of its
//! visible part) stands in while omfp's UI covers it. Each view has a user content manager of its own: its widget's
//! scripts, and the channel its page posts its widget messages through (a script message handler of that view only).
//! The widget's messages to the page run in the view with `evaluate_javascript`, in the page's own script world.
//!
//! A right click the view's page left alone opens omfp's menu instead of the `WebKit` one (UI-1007): the view's
//! `context-menu` signal tells the window's page where it was and on what (the `WebKit` hit test), and the menu's
//! editing commands come back as `{"edit": …}` messages, run as `WebKitGTK`'s own (`execute_editing_command`).
//! Shift-right-click keeps the `WebKit` menu.
//!
//! A view's place is its margins (the placeholder's corner) and its size request (the placeholder's size). The overlay
//! allocates each view exactly that box: by default it would give a view up to its natural width, which `WebKitGTK`
//! sets to the width of the page's content, so a page wider than its placeholder would spread over the panels beside it
//! up to the window's edge (UI-683).
//!
//! The views' web processes run in `WebKitGTK`'s sandbox (UI-689): `bubblewrap` with seccomp, no network of their own
//! and none of the user's files, so a page that breaks into its web process cannot read `~/.ssh` or the daemon's
//! token. The API of 4.1 leaves it off unless a context asks for it before its first web process. The window's own
//! page is not sandboxed: Tauri makes its context and loads the page before the window can ask.

use std::cell::RefCell;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use gtk::glib;
use gtk::prelude::*;
use tauri::{Url, WebviewWindow};
use webkit2gtk::{
    CookieManagerExt as _, CookiePersistentStorage, HitTestResultExt as _, LoadEvent,
    NavigationPolicyDecision, NavigationPolicyDecisionExt, PolicyDecisionExt as _,
    PolicyDecisionType, SnapshotOptions, SnapshotRegion, URIRequestExt as _,
    UserContentInjectedFrames, UserContentManager, UserContentManagerExt as _, UserScript,
    UserScriptInjectionTime, WebContext, WebContextExt as _, WebView, WebViewExt as _,
    WebsiteDataManager, WebsiteDataManagerExt as _,
};

use super::{
    CAPTURE_TIMEOUT, Command, Edit, Engine, MAX_PAGE_MESSAGE, MenuAt, Message, PAGE_HANDLER,
    Placement, Setup, Transport, Views, channel_script, focused_call, freeze_call, handler,
    loaded_call, menu_call, message_call, navigated_call, opened_call, parse_message, shows,
    thaw_call, unavailable_call, view_loads,
};

/// The views of the window: GTK widgets over its page.
struct Gtk {
    overlay: gtk::Overlay,
    /// Where the views keep their web data; their web context is made with the first view, once the sandbox is known
    /// to work (UI-689).
    data: PathBuf,
    /// The window, to tell its page where a view went.
    window: WebviewWindow,
    /// The window's page, which gets the keyboard focus back from a view (UI-688). Weak: the page keeps its message
    /// handler, which keeps the views.
    page: glib::WeakRef<WebView>,
    /// The daemon's origin: a view never loads its pages (UI-684).
    origin: String,
}

/// Puts the window's page into a `gtk::Overlay` and draws a native view over every placeholder the page's [`script`]
/// with `nonce` reports. The views keep their web data (cookies: a sign-in) in `data`, apart from the daemon page's
/// storage, through one web context for every window of the process (UI-225). Failures are reported and leave
/// `WebView`s blank.
pub fn follow(window: &WebviewWindow, origin: String, nonce: &str, data: &Path) {
    let name = handler(nonce);
    let data = data.to_path_buf();
    let owner = window.clone();
    let followed = window.with_webview(move |webview| {
        let page = webview.inner();
        let Some(parent) = page
            .parent()
            .and_then(|parent| parent.downcast::<gtk::Box>().ok())
        else {
            eprintln!("omfp desktop: no web views, the window's web view is not in a box");
            return;
        };
        let Some(manager) = page.user_content_manager() else {
            eprintln!(
                "omfp desktop: no web views, the window's web view has no user content manager"
            );
            return;
        };
        if !manager.register_script_message_handler(&name) {
            eprintln!("omfp desktop: no web views, cannot register their message handler");
            return;
        }
        let overlay = gtk::Overlay::new();
        overlay.connect_get_child_position(|_, child| {
            let view = child.downcast_ref::<WebView>()?;
            let (width, height) = view.size_request();
            // The margins are part of the box: the allocation takes them off again.
            Some(gtk::gdk::Rectangle::new(
                0,
                0,
                view.margin_start() + width,
                view.margin_top() + height,
            ))
        });
        parent.remove(&page);
        overlay.add(&page);
        parent.pack_start(&overlay, true, true, 0);
        overlay.show_all();
        // UI-697: taking the page out of its box left its window without a focus widget, and the keys went nowhere
        // until a click; the page had the focus Tauri gives a new window's webview.
        page.grab_focus();
        let engine = Gtk {
            overlay,
            data,
            window: owner,
            page: page.downgrade(),
            origin: origin.clone(),
        };
        let views = std::cell::RefCell::new(Views::new(engine, origin));
        // The view keeps its manager, which keeps this handler: a weak reference, no cycle.
        let page = page.downgrade();
        manager.connect_script_message_received(Some(&name), move |_, message| {
            let (Some(page), Some(json)) = (page.upgrade(), message.js_value()) else {
                return;
            };
            match parse_message(&json.to_string()) {
                Some(Message::Slots { slots, setups, .. }) => {
                    views.borrow_mut().sync(&slots, setups, page.zoom_level());
                }
                Some(Message::Command { id, command }) => views.borrow().command(&id, command),
                Some(Message::Focus { id, focus }) => views.borrow().focus(&id, focus),
                Some(Message::Post { id, json }) => views.borrow().post(&id, &json),
                Some(Message::Edit { id, edit }) => {
                    if let Some(view) = views.borrow().view(&id) {
                        view.execute_editing_command(editing_command(edit));
                    }
                }
                Some(Message::Captured { id, generation }) => {
                    views.borrow().captured(&id, generation);
                }
                None => {}
            }
        });
    });
    if let Err(error) = followed {
        eprintln!("omfp desktop: no web views: {error}");
    }
}

thread_local! {
    /// The web contexts of the views, by data directory, on GTK's main thread: one per directory in the process, so
    /// every window's views share one cookie jar (UI-225). A second context on the same directory would be a second
    /// network session keeping its own jar in memory and writing over the first one's file.
    static CONTEXTS: RefCell<HashMap<PathBuf, WebContext>> = RefCell::default();
}

/// What [`probe_in_child`] found, and when (UI-689): a success holds for the process; a failure is tried again once
/// [`PROBE_RETRY`] passed, so a probe that failed for a passing reason does not keep pages closed until a restart.
static SANDBOX: Mutex<Option<(Instant, Result<(), String>)>> = Mutex::new(None);

/// How long a failed probe's answer holds before the next view tries again.
const PROBE_RETRY: Duration = Duration::from_secs(30);

/// How long the probe may take to load a page in a sandboxed web process.
const PROBE_TIMEOUT: Duration = Duration::from_secs(20);

/// Whether `WebKitGTK` can sandbox a web process here (UI-689): `Err` says why not. Probes on the first call, again
/// after a failure that is [`PROBE_RETRY`] old; waits for a probe another thread is running.
fn sandbox() -> Result<(), String> {
    let mut found = SANDBOX.lock().unwrap_or_else(PoisonError::into_inner);
    match &*found {
        Some((_, Ok(()))) => return Ok(()),
        Some((at, Err(reason))) if at.elapsed() < PROBE_RETRY => return Err(reason.clone()),
        _ => {}
    }
    let result = probe_in_child();
    if let Err(reason) = &result {
        eprintln!("omfp desktop: web pages do not open, their sandbox does not start: {reason}");
    }
    *found = Some((Instant::now(), result.clone()));
    result
}

/// Starts finding whether web processes can be sandboxed (UI-689), in the background: by the time a widget shows a
/// web page the answer is usually there.
pub fn check_sandbox() {
    std::thread::spawn(|| {
        let _ = sandbox();
    });
}

/// `omfp desktop --sandbox-probe` in a process of its own: when bubblewrap or its D-Bus proxy cannot start (no user
/// namespaces, as under Ubuntu's `AppArmor` rule), `WebKitGTK` aborts the whole process, which must not be the one
/// showing the windows. `Err` holds the probe's last words.
fn probe_in_child() -> Result<(), String> {
    let exe =
        std::env::current_exe().map_err(|error| format!("cannot find this executable: {error}"))?;
    let output = std::process::Command::new(exe)
        .args(["desktop", "--sandbox-probe"])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .output()
        .map_err(|error| format!("cannot start the probe: {error}"))?;
    if output.status.success() {
        return Ok(());
    }
    let stderr = String::from_utf8_lossy(&output.stderr);
    let said: Vec<&str> = stderr
        .lines()
        .filter(|line| line.contains("bwrap") || line.contains("ERROR") || line.contains("omfp"))
        .collect();
    Err(if said.is_empty() {
        format!("the probe ended with {}", output.status)
    } else {
        said.join("; ")
    })
}

/// Runs `omfp desktop --sandbox-probe` (UI-689): loads an empty page in a sandboxed web process of a view that is never
/// shown; returns 0 once it loaded, 1 when its web process ended or nothing loaded within [`PROBE_TIMEOUT`]. `WebKitGTK`
/// aborts this process itself when the sandbox cannot start. The view is in no window and draws nothing: in an
/// offscreen window, `WebKitGTK` could ask that window for a GL context it cannot have and abort for that instead
/// (`GDK is not able to create a GL context`), which is no word on the sandbox.
pub fn probe() -> anyhow::Result<i32> {
    gtk::init()?;
    let context = WebContext::new_ephemeral();
    context.set_sandbox_enabled(true);
    let view = WebView::builder().web_context(&context).build();
    let main_loop = glib::MainLoop::new(None, false);
    let loaded = std::rc::Rc::new(std::cell::Cell::new(false));
    view.connect_load_changed({
        let (main_loop, loaded) = (main_loop.clone(), std::rc::Rc::clone(&loaded));
        move |_, event| {
            if event == LoadEvent::Finished {
                loaded.set(true);
                main_loop.quit();
            }
        }
    });
    view.connect_web_process_terminated({
        let main_loop = main_loop.clone();
        move |_, reason| {
            eprintln!("omfp desktop: the sandboxed web process ended: {reason:?}");
            main_loop.quit();
        }
    });
    glib::timeout_add_local_once(PROBE_TIMEOUT, {
        let main_loop = main_loop.clone();
        move || {
            eprintln!(
                "omfp desktop: the sandboxed web process showed nothing in {PROBE_TIMEOUT:?}"
            );
            main_loop.quit();
        }
    });
    view.load_html("<!doctype html>", None);
    main_loop.run();
    Ok(i32::from(!loaded.get()))
}

/// The web context of the views: web data and cookies kept in `data`; `Err` says why web processes cannot be sandboxed
/// here, when they cannot (UI-689).
fn web_context(data: &Path) -> Result<WebContext, String> {
    sandbox()?;
    Ok(CONTEXTS.with_borrow_mut(|contexts| {
        contexts
            .entry(data.to_path_buf())
            .or_insert_with(|| new_web_context(data))
            .clone()
    }))
}

/// A web context keeping its web data and cookies in `data`, its web processes sandboxed (UI-689): turned on before
/// any view of it exists, so before its first web process.
fn new_web_context(data: &Path) -> WebContext {
    let directory = data.to_string_lossy();
    let manager = WebsiteDataManager::builder()
        .base_cache_directory(directory.as_ref())
        .base_data_directory(directory.as_ref())
        .build();
    if let Some(cookies) = manager.cookie_manager() {
        cookies.set_persistent_storage(
            &data.join("cookies").to_string_lossy(),
            CookiePersistentStorage::Text,
        );
    }
    let context = WebContext::builder().website_data_manager(&manager).build();
    context.set_sandbox_enabled(true);
    context
}

/// Runs `js` in the window's page, at the main loop's next idle round, in the order asked. Never at once: a view's
/// signals also fire while Tauri disposes the window (its focus moves away), and Tauri then holds its window store,
/// so a call into it panics inside GTK's signal emission, which aborts the process with every window.
fn tell(window: &WebviewWindow, js: String) {
    let window = window.clone();
    glib::idle_add_local_once(move || {
        if let Err(error) = window.eval(js) {
            eprintln!("omfp desktop: cannot tell the page about a web view: {error}");
        }
    });
}

/// Tells the page where the view of placeholder `id` is now.
fn report(window: &WebviewWindow, id: &str, view: &WebView) {
    if let Some(uri) = view.uri() {
        tell(
            window,
            navigated_call(
                id,
                &uri,
                Some(view.can_go_back()),
                Some(view.can_go_forward()),
            ),
        );
    }
}

/// UI-1007: a right click in `view`'s page that the page left alone opens omfp's menu over placeholder `id` instead of
/// the `WebKit` one; Shift-right-click keeps it. `page` is the window's page, whose zoom places the menu.
fn follow_menu(view: &WebView, window: &WebviewWindow, id: &str, page: &glib::WeakRef<WebView>) {
    let (window, placeholder, page) = (window.clone(), id.to_owned(), page.clone());
    view.connect_context_menu(move |view, _, event, hit| {
        let shift = gtk::gdk::ModifierType::SHIFT_MASK;
        if event.state().is_some_and(|state| state.contains(shift)) {
            return false;
        }
        // The pointer in the view (none from the keyboard's menu key: its corner), then in the window's page's CSS
        // pixels, as the page placed the view (UI-683).
        let (x, y) = event.coords().unwrap_or_default();
        let zoom = page.upgrade().map_or(1.0, |page| page.zoom_level());
        let css = |margin: i32, offset: f64| (f64::from(margin) + offset) / zoom;
        let at = MenuAt {
            x: css(view.margin_start(), x),
            y: css(view.margin_top(), y),
            link: hit.link_uri().map(String::from),
            image: hit.image_uri().map(String::from),
            editable: hit.context_is_editable(),
            selection: hit.context_is_selection(),
            can_go_back: view.can_go_back(),
            can_go_forward: view.can_go_forward(),
        };
        tell(&window, menu_call(&placeholder, &at));
        true
    });
}

impl Engine for Gtk {
    type View = WebView;

    /// A link to a new window opens in the view itself (UI-684), or goes to the widget when it opens new windows itself
    /// (UI-696); the view gets no permission (`WebKitGTK` denies the requests nobody handles), and only its widget's
    /// scripts (UI-687).
    fn open(&mut self, id: &str, url: &str, setup: &Setup, key: &str) -> Option<WebView> {
        // UI-689: no page outside the sandbox; the placeholder says why.
        let context = match web_context(&self.data) {
            Ok(context) => context,
            Err(reason) => {
                tell(&self.window, unavailable_call(id, &reason));
                return None;
            }
        };
        let manager = UserContentManager::new();
        let script = |source: &str| {
            UserScript::new(
                source,
                UserContentInjectedFrames::TopFrame,
                UserScriptInjectionTime::Start,
                &[],
                &[],
            )
        };
        if setup.channel {
            if manager.register_script_message_handler(PAGE_HANDLER) {
                manager.add_script(&script(&channel_script(Transport::Handler, key)));
                let (window, placeholder) = (self.window.clone(), id.to_owned());
                manager.connect_script_message_received(Some(PAGE_HANDLER), move |_, message| {
                    let Some(json) = message.js_value().map(|value| value.to_string()) else {
                        return;
                    };
                    if json.len() <= MAX_PAGE_MESSAGE {
                        tell(&window, message_call(&placeholder, &json));
                    }
                });
            } else {
                eprintln!(
                    "omfp desktop: a web view gets no channel, cannot register its message handler"
                );
            }
        }
        for source in &setup.scripts {
            manager.add_script(&script(source));
        }
        let view = WebView::builder()
            .web_context(&context)
            .user_content_manager(&manager)
            .build();
        view.set_halign(gtk::Align::Start);
        view.set_valign(gtk::Align::Start);
        // Every load of the page or its frames, a redirect or a link included, keeps to what a view may show.
        let origin = self.origin.clone();
        view.connect_decide_policy(move |_, decision, kind| {
            if !matches!(
                kind,
                PolicyDecisionType::NavigationAction | PolicyDecisionType::NewWindowAction
            ) {
                return false;
            }
            let target = decision
                .downcast_ref::<NavigationPolicyDecision>()
                .and_then(NavigationPolicyDecisionExt::navigation_action)
                .and_then(|action| action.request())
                .and_then(|request| request.uri());
            if target.is_some_and(|uri| Url::parse(&uri).is_ok_and(|url| view_loads(&url, &origin)))
            {
                return false;
            }
            decision.ignore();
            true
        });
        let origin = self.origin.clone();
        let (window, placeholder, windows) = (self.window.clone(), id.to_owned(), setup.windows);
        // A link to a new window: a `target="_blank"` link, a middle or Ctrl click, the context menu's "Open Link in New
        // Window", `window.open`. No new view is ever made, so the new page has no `window.opener`.
        view.connect_create(move |view, action| {
            let target = action.clone().request().and_then(|request| request.uri());
            if let Some(target) =
                target.filter(|target| Url::parse(target).is_ok_and(|url| shows(&url, &origin)))
            {
                if windows {
                    let gesture = action.is_user_gesture();
                    tell(&window, opened_call(&placeholder, &target, gesture));
                } else {
                    view.load_uri(&target);
                }
            }
            None
        });
        let (window, placeholder) = (self.window.clone(), id.to_owned());
        view.connect_uri_notify(move |view| report(&window, &placeholder, view));
        let (window, placeholder) = (self.window.clone(), id.to_owned());
        view.connect_load_changed(move |view, event| {
            if event == LoadEvent::Finished {
                report(&window, &placeholder, view);
                tell(&window, loaded_call(&placeholder));
            }
        });
        let (window, placeholder) = (self.window.clone(), id.to_owned());
        view.connect_is_focus_notify(move |view| {
            tell(&window, focused_call(&placeholder, view.is_focus()));
        });
        follow_menu(&view, &self.window, id, &self.page);
        self.overlay.add_overlay(&view);
        view.load_uri(url);
        Some(view)
    }

    fn load(&self, view: &WebView, url: &str) {
        view.load_uri(url);
    }

    fn current(&self, view: &WebView) -> Option<String> {
        view.uri().map(String::from)
    }

    fn place(&self, view: &WebView, at: Placement) {
        view.set_margin_start(at.x);
        view.set_margin_top(at.y);
        view.set_size_request(at.width, at.height);
    }

    fn show(&self, view: &WebView) {
        view.show();
    }

    fn hide(&self, view: &WebView) {
        view.hide();
    }

    /// Without a capture the view hides at once all the same: omfp's UI must stay on top.
    fn freeze(&self, view: &WebView, id: &str, frozen: &Arc<AtomicU64>, generation: u64) {
        let (shown, frozen, window, id) = (
            view.clone(),
            Arc::clone(frozen),
            self.window.clone(),
            id.to_owned(),
        );
        view.snapshot(
            SnapshotRegion::Visible,
            SnapshotOptions::NONE,
            None::<&gtk::gio::Cancellable>,
            move |surface| {
                if frozen.load(Ordering::SeqCst) != generation {
                    return;
                }
                let Some(src) = surface.ok().and_then(|surface| capture_url(&surface)) else {
                    shown.hide();
                    return;
                };
                tell(&window, freeze_call(&id, generation, &src));
                glib::timeout_add_local_once(CAPTURE_TIMEOUT, move || {
                    if frozen.load(Ordering::SeqCst) == generation {
                        shown.hide();
                    }
                });
            },
        );
    }

    fn thaw(&self, id: &str) {
        tell(&self.window, thaw_call(id));
    }

    fn act(&self, view: &WebView, command: Command) {
        match command {
            Command::Reload => view.reload(),
            Command::Back => view.go_back(),
            Command::Forward => view.go_forward(),
        }
    }

    fn focus(&self, view: &WebView) {
        view.grab_focus();
    }

    fn blur(&self, _: &WebView) {
        if let Some(page) = self.page.upgrade() {
            page.grab_focus();
        }
    }

    fn focused(&self, view: &WebView) -> bool {
        view.is_focus()
    }

    fn run(&self, view: &WebView, js: &str) {
        view.evaluate_javascript(js, None, None, None::<&gtk::gio::Cancellable>, |_| {});
    }

    fn close(&self, view: WebView) {
        self.overlay.remove(&view);
    }
}

/// The JPEG quality of a capture: encoding it takes about a tenth of a PNG's time at the same size (2 ms instead of 25
/// for a 1228 × 767 page, 7 instead of 89 at twice the scale), and it only shows while something covers the view.
const CAPTURE_QUALITY: &str = "90";

/// A capture as a `data:` URL of a JPEG image.
fn capture_url(surface: &gtk::cairo::Surface) -> Option<String> {
    let image = gtk::cairo::ImageSurface::try_from(surface.clone()).ok()?;
    let pixbuf = gtk::gdk::pixbuf_get_from_surface(&image, 0, 0, image.width(), image.height())?;
    let jpeg = pixbuf
        .save_to_bufferv("jpeg", &[("quality", CAPTURE_QUALITY)])
        .ok()?;
    Some(format!(
        "data:image/jpeg;base64,{}",
        glib::base64_encode(&jpeg)
    ))
}

/// `WebKitGTK`'s name of an editing command (its `WEBKIT_EDITING_COMMAND_*`).
fn editing_command(edit: Edit) -> &'static str {
    match edit {
        Edit::Cut => "Cut",
        Edit::Copy => "Copy",
        Edit::Paste => "Paste",
        Edit::SelectAll => "SelectAll",
    }
}
