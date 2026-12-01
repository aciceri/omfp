//! The Linux engine of the native web views (UI-682..UI-685, UI-687, UI-688): `WebKitGTK` views in a `gtk::Overlay`
//! holding the window's page. The page posts through a script message handler (UI-283's channel); each view reports
//! where it went as its `uri` changes, when it finished loading and when it became or stopped being the window's focus
//! widget (`is-focus`: where the keys go, whether or not the window is active), and its capture (a snapshot of its
//! visible part) stands in while omfp's UI covers it. Each view has a user content manager of its own: its widget's
//! scripts, and the channel its page posts its widget messages through (a script message handler of that view only).
//! The widget's messages to the page run in the view with `evaluate_javascript`, in the page's own script world.
//!
//! A page's `window.open` with a user's gesture, in a view whose widget has `onOpenWindow`, gets a view related to its
//! opener's (UI-698): `WebKit` makes its page from a copy of the opener's page configuration, so it runs in the
//! opener's web process with `window.opener`, and shares the opener's user content manager — its scripts and its
//! message handler. Every view therefore has a route of its own: the window activates the channel of each document a
//! view commits with it, its posts carry it, and the window maps routes to placeholders. The new view waits, hidden in
//! the overlay, until a placeholder adopts it; `ready-to-show` tells the opener's widget its token. `WebKit` keeps the
//! reference `create` hands it and never releases it, so closing such a view destroys it explicitly, through a hidden
//! toplevel that closes (`gtk_widget_destroy` is `unsafe` in gtk-rs): only then does its page close, and its opener see
//! it closed.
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
use std::rc::Rc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use gtk::glib;
use gtk::prelude::*;
use tauri::{Url, WebviewWindow};
use webkit2gtk::{
    CookieManagerExt as _, CookiePersistentStorage, HitTestResultExt as _, LoadEvent,
    NavigationAction, NavigationPolicyDecision, NavigationPolicyDecisionExt, NavigationType,
    PolicyDecisionExt as _, PolicyDecisionType, SnapshotOptions, SnapshotRegion,
    URIRequestExt as _, UserContentInjectedFrames, UserContentManager, UserContentManagerExt as _,
    UserScript, UserScriptInjectionTime, WebContext, WebContextExt as _, WebView, WebViewExt as _,
    WebsiteDataManager, WebsiteDataManagerExt as _,
};

use super::{
    CAPTURE_TIMEOUT, Command, Edit, Engine, MAX_PAGE_MESSAGE, MenuAt, Message, PAGE_HANDLER,
    POPUP_WAIT, Placement, Setup, Transport, Views, activate_call, channel_script, closed_call,
    focused_call, freeze_call, handler, loaded_call, menu_call, message_call, navigated_call,
    opened_call, parse_message, routed, shows, thaw_call, unavailable_call, view_loads,
};

/// The views of the window: GTK widgets over its page. Cheap to clone: the views' signal handlers keep a clone.
#[derive(Clone)]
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
    /// The placeholder of each view's route: a view a page opened has none until adopted (UI-698).
    routes: Rc<RefCell<HashMap<String, String>>>,
    /// The views pages opened that wait for a placeholder, by token (UI-698).
    popups: Rc<RefCell<HashMap<String, Popup>>>,
}

/// A view of the window.
#[derive(Debug)]
struct Page {
    view: WebView,
    /// What its page's posts and reports go by ([`Gtk::routes`]).
    route: String,
    /// The user content manager its page posts through: its own, or its opener's for a view a page opened (UI-698),
    /// kept with its message handler as long as the view, which may outlive its opener.
    #[expect(dead_code, reason = "held for its lifetime only")]
    manager: UserContentManager,
    /// Whether a page's `window.open` made it (UI-698): `WebKit` holds a reference to it.
    opened: bool,
}

/// A view a page opened, waiting for a placeholder (UI-698), the key of its page's channel (its opener's), and whether
/// its page has one.
struct Popup {
    page: Page,
    key: String,
    channel: bool,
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
            routes: Rc::default(),
            popups: Rc::default(),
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
                    if let Some(page) = views.borrow().view(&id) {
                        page.view.execute_editing_command(editing_command(edit));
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

/// Runs `js` in the top frame of `view`'s page, in the page's own script world.
fn evaluate(view: &WebView, js: &str) {
    view.evaluate_javascript(js, None, None, None::<&gtk::gio::Cancellable>, |_| {});
}

/// Destroys `view`, which `WebKit` keeps a reference to since `create` handed it over (UI-698): only a destroyed view
/// closes its page. A toplevel destroys its children when it closes, and closing one is safe where destroying a widget
/// is not: the view goes into a hidden window that closes at the main loop's next idle round.
fn destroy(view: &WebView) {
    let holder = gtk::Window::new(gtk::WindowType::Toplevel);
    holder.add(view);
    holder.realize();
    holder.close();
}

impl Gtk {
    /// The placeholder of the view of `route`: none for a view a page opened that no placeholder adopted yet.
    fn placeholder(&self, route: &str) -> Option<String> {
        self.routes.borrow().get(route).cloned()
    }

    /// Tells the page `call(placeholder)` about the view of `route`, if it has a placeholder.
    fn tell_about(&self, route: &str, call: impl FnOnce(&str) -> String) {
        if let Some(placeholder) = self.placeholder(route) {
            tell(&self.window, call(&placeholder));
        }
    }

    /// Tells the page where the view of `route` is now.
    fn report(&self, route: &str, view: &WebView) {
        if let Some(uri) = view.uri() {
            self.tell_about(route, |id| {
                navigated_call(
                    id,
                    &uri,
                    Some(view.can_go_back()),
                    Some(view.can_go_forward()),
                )
            });
        }
    }

    /// Follows a new view: its loads keep to what a view may show (UI-684), its links to new windows go where its
    /// `setup` says (UI-696, UI-698), and it reports where it went, its loads, its focus (UI-688), its right clicks
    /// (UI-1007) and its `window.close()` for its placeholder. Each document it commits while it has a placeholder gets
    /// its route ([`activate_call`] with `key`) when it has a channel: until then its posts wait in the page.
    /// `manager` is the user content manager its page posts through. Returns the view's route.
    fn follow_view(
        &self,
        view: &WebView,
        setup: &Setup,
        key: &str,
        manager: &UserContentManager,
    ) -> String {
        let route = super::super::page_nonce();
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
        let gtk = self.clone();
        let opener = Opener {
            setup: setup.clone(),
            key: key.to_owned(),
            route: route.clone(),
            manager: manager.clone(),
        };
        view.connect_create(move |view, action| gtk.create(view, action, &opener));
        let (gtk, own) = (self.clone(), route.clone());
        view.connect_uri_notify(move |view| gtk.report(&own, view));
        let (gtk, own) = (self.clone(), route.clone());
        let activation = setup.channel.then(|| activate_call(key, &route));
        view.connect_load_changed(move |view, event| match event {
            LoadEvent::Committed => {
                if let Some(js) = &activation
                    && gtk.placeholder(&own).is_some()
                {
                    evaluate(view, js);
                }
            }
            LoadEvent::Finished => {
                gtk.report(&own, view);
                gtk.tell_about(&own, loaded_call);
            }
            _ => {}
        });
        let (gtk, own) = (self.clone(), route.clone());
        view.connect_is_focus_notify(move |view| {
            let focused = view.is_focus();
            gtk.tell_about(&own, |id| focused_call(id, focused));
        });
        self.follow_menu(view, &route);
        let (gtk, own) = (self.clone(), route.clone());
        view.connect_close(move |_| gtk.closing(&own));
        route
    }

    /// A link to a new window: a `target="_blank"` link, a middle or Ctrl click, the context menu's "Open Link in New
    /// Window", `window.open`, a form posting to a new window. A link opens in the view itself, or goes to the widget
    /// when its `onOpenWindow` takes new windows (UI-696), with no view made, so its page has no `window.opener`; any
    /// other with a user's gesture gets a view related to `view`, which waits for a placeholder (UI-698).
    fn create(
        &self,
        view: &WebView,
        action: &NavigationAction,
        opener: &Opener,
    ) -> Option<gtk::Widget> {
        let target = action
            .request()
            .and_then(|request| request.uri())
            .map(String::from)
            .filter(|target| Url::parse(target).is_ok_and(|url| shows(&url, &self.origin)));
        let gesture = action.is_user_gesture();
        if opener.setup.windows
            && gesture
            && action.navigation_type() != NavigationType::LinkClicked
        {
            let url = target.unwrap_or_else(|| "about:blank".to_owned());
            return Some(self.popup(view, url, opener).upcast());
        }
        if let Some(target) = target {
            if opener.setup.windows {
                self.tell_about(&opener.route, |id| opened_call(id, &target, gesture, None));
            } else {
                view.load_uri(&target);
            }
        }
        None
    }

    /// The view of a new window `opener`'s page opened on `url` (UI-698): related to `view`, so `WebKit` makes its page
    /// from the opener's, with its scripts and channel. Hidden in the overlay, it waits under a token for a placeholder;
    /// the opener's widget gets the token once `WebKit` says the window may show, and the view closes after
    /// [`POPUP_WAIT`] if no placeholder took it by then.
    fn popup(&self, view: &WebView, url: String, opener: &Opener) -> WebView {
        let popup = WebView::builder().related_view(view).build();
        let route = self.follow_view(&popup, &opener.setup, &opener.key, &opener.manager);
        self.overlay.add_overlay(&popup);
        let token = super::super::page_nonce();
        let (gtk, opener_route, told) = (self.clone(), opener.route.clone(), token.clone());
        popup.connect_ready_to_show(move |_| {
            gtk.tell_about(&opener_route, |id| opened_call(id, &url, true, Some(&told)));
        });
        let page = Page {
            view: popup.clone(),
            route,
            manager: opener.manager.clone(),
            opened: true,
        };
        self.popups.borrow_mut().insert(
            token.clone(),
            Popup {
                page,
                key: opener.key.clone(),
                channel: opener.setup.channel,
            },
        );
        let gtk = self.clone();
        glib::timeout_add_local_once(POPUP_WAIT, move || {
            let waiting = gtk.popups.borrow_mut().remove(&token);
            if let Some(waiting) = waiting {
                gtk.close(waiting.page);
            }
        });
        popup
    }

    /// The page of the view of `route` called `window.close()`: its placeholder hears it (UI-698), and a view no
    /// placeholder adopted yet closes.
    fn closing(&self, route: &str) {
        if self.placeholder(route).is_some() {
            self.tell_about(route, closed_call);
            return;
        }
        let token = self
            .popups
            .borrow()
            .iter()
            .find(|(_, popup)| popup.page.route == route)
            .map(|(token, _)| token.clone());
        let waiting = token.and_then(|token| self.popups.borrow_mut().remove(&token));
        if let Some(waiting) = waiting {
            self.close(waiting.page);
        }
    }

    /// UI-1007: a right click in `view`'s page that the page left alone opens omfp's menu over its placeholder instead
    /// of the `WebKit` one; Shift-right-click keeps it. The window's page's zoom places the menu.
    fn follow_menu(&self, view: &WebView, route: &str) {
        let (gtk, route) = (self.clone(), route.to_owned());
        view.connect_context_menu(move |view, _, event, hit| {
            let shift = gtk::gdk::ModifierType::SHIFT_MASK;
            if event.state().is_some_and(|state| state.contains(shift)) {
                return false;
            }
            let Some(placeholder) = gtk.placeholder(&route) else {
                return false;
            };
            // The pointer in the view (none from the keyboard's menu key: its corner), then in the window's page's CSS
            // pixels, as the page placed the view (UI-683).
            let (x, y) = event.coords().unwrap_or_default();
            let zoom = gtk.page.upgrade().map_or(1.0, |page| page.zoom_level());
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
            tell(&gtk.window, menu_call(&placeholder, &at));
            true
        });
    }
}

/// What the new windows of a view's page take from it (UI-698).
struct Opener {
    setup: Setup,
    /// The key of its channel.
    key: String,
    /// The opener's route: its widget hears of the new window.
    route: String,
    /// The user content manager its page posts through.
    manager: UserContentManager,
}

impl Engine for Gtk {
    type View = Page;

    /// A link to a new window opens in the view itself (UI-684), or goes to the widget when it opens new windows itself
    /// (UI-696, UI-698); the view gets no permission (`WebKitGTK` denies the requests nobody handles), and only its
    /// widget's scripts (UI-687).
    fn open(&mut self, id: &str, url: &str, setup: &Setup, key: &str) -> Option<Page> {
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
                // The pages of the views this one's page opens post here too: the route says whose it is.
                let (window, routes) = (self.window.clone(), Rc::clone(&self.routes));
                manager.connect_script_message_received(Some(PAGE_HANDLER), move |_, message| {
                    let Some(post) = message.js_value().map(|value| value.to_string()) else {
                        return;
                    };
                    let Some((route, json)) = routed(&post) else {
                        return;
                    };
                    let placeholder = routes.borrow().get(route).cloned();
                    if let Some(placeholder) = placeholder
                        && json.len() <= MAX_PAGE_MESSAGE
                    {
                        tell(&window, message_call(&placeholder, json));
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
        let route = self.follow_view(&view, setup, key, &manager);
        self.routes
            .borrow_mut()
            .insert(route.clone(), id.to_owned());
        self.overlay.add_overlay(&view);
        view.load_uri(url);
        Some(Page {
            view,
            route,
            manager,
            opened: false,
        })
    }

    fn load(&self, page: &Page, url: &str) {
        page.view.load_uri(url);
    }

    fn current(&self, page: &Page) -> Option<String> {
        page.view.uri().map(String::from)
    }

    fn place(&self, page: &Page, at: Placement) {
        page.view.set_margin_start(at.x);
        page.view.set_margin_top(at.y);
        page.view.set_size_request(at.width, at.height);
    }

    fn show(&self, page: &Page) {
        page.view.show();
    }

    fn hide(&self, page: &Page) {
        page.view.hide();
    }

    /// Without a capture the view hides at once all the same: omfp's UI must stay on top.
    fn freeze(&self, page: &Page, id: &str, frozen: &Arc<AtomicU64>, generation: u64) {
        let (shown, frozen, window, id) = (
            page.view.clone(),
            Arc::clone(frozen),
            self.window.clone(),
            id.to_owned(),
        );
        page.view.snapshot(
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

    fn act(&self, page: &Page, command: Command) {
        match command {
            Command::Reload => page.view.reload(),
            Command::Back => page.view.go_back(),
            Command::Forward => page.view.go_forward(),
        }
    }

    fn focus(&self, page: &Page) {
        page.view.grab_focus();
    }

    fn blur(&self, _: &Page) {
        if let Some(page) = self.page.upgrade() {
            page.grab_focus();
        }
    }

    fn focused(&self, page: &Page) -> bool {
        page.view.is_focus()
    }

    fn run(&self, page: &Page, js: &str) {
        evaluate(&page.view, js);
    }

    fn close(&self, page: Page) {
        self.routes.borrow_mut().remove(&page.route);
        self.overlay.remove(&page.view);
        if page.opened {
            destroy(&page.view);
        }
    }

    /// The view waiting under `token` gets the placeholder `id`: its page's posts go there from now on, and the widget
    /// hears where its page is and, when it is not loading, that it loaded.
    fn adopt(&mut self, token: &str, id: &str) -> Option<(Page, String)> {
        let popup = self.popups.borrow_mut().remove(token)?;
        self.routes
            .borrow_mut()
            .insert(popup.page.route.clone(), id.to_owned());
        if popup.channel {
            evaluate(
                &popup.page.view,
                &activate_call(&popup.key, &popup.page.route),
            );
        }
        self.report(&popup.page.route, &popup.page.view);
        if !popup.page.view.is_loading() {
            tell(&self.window, loaded_call(id));
        }
        Some((popup.page, popup.key))
    }

    fn closed(&self, id: &str) {
        tell(&self.window, closed_call(id));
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
