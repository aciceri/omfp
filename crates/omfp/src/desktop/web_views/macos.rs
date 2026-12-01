//! The macOS engine of the native web views (UI-686, UI-687, UI-688): Tauri child webviews (`WKWebView`s) over the
//! window's page. Unlike Linux, Tauri places a child webview where it is asked to on macOS, so no container is needed.
//! A page's `window.open` makes no view of its own (UI-698): Tauri hands the page's configuration only to a new window
//! it makes itself, never to a child webview, so a page's new window comes to the widget as a link would, without a
//! `window.opener`.
//! The page posts through navigations of hidden frames to [`SCHEME`], which the window's navigation handler hands to
//! [`on_navigation`]; a view's page posts its widget's messages, its same-document navigations and whether it has the
//! keyboard focus the same way, to [`super::MESSAGE_SCHEME`], caught by the view's own navigation handler, which also
//! keeps every load to what a view may show. Without `unsafe` code there is no way to the `WKWebView` behind a Tauri
//! webview, so a covered view hides without a capture, whether the page can go back or forward is unknown, back and
//! forward run the page's own `history`, and whether a view has the focus is what its page last said. Focus moves
//! with Tauri's `set_focus` (the webview becomes the window's first responder), and the widget's messages to the page
//! run in it with `eval`.

use std::sync::atomic::AtomicU64;
use std::sync::{Arc, Mutex, PoisonError};

use tauri::webview::{NewWindowResponse, PageLoadEvent, PermissionResponse, WebviewBuilder};
use tauri::{LogicalPosition, LogicalSize, Manager as _, Url, Webview, WebviewUrl, WebviewWindow};

use super::{
    Command, Engine, MAX_PAGE_MESSAGE, Message, PagePost, Placement, SCHEME, Setup, Transport,
    Views, channel_script, closed_call, focused_call, loaded_call, location_script, message_call,
    navigated_call, opened_call, page_post, posted, shows, view_loads,
};

/// The views of the window once it exists, shared with its navigation handler, which runs before the window is built.
pub type SharedViews = Arc<Mutex<Option<Views<Children>>>>;

/// The views of the window: child webviews of its `main` window.
pub struct Children {
    window: WebviewWindow,
    /// The data store of every view (cookies: a sign-in), apart from the daemon page's.
    store: [u8; 16],
    /// The daemon's origin: a view never loads its pages (UI-684).
    origin: String,
    /// The number of the last view made: a child webview's label must be unique in the app, every window's included.
    made: u64,
    /// The label of the view with the keyboard focus (UI-688): as its page last said, or as last given by `focus`.
    /// One view at most: the window has one first responder.
    focus: Arc<Mutex<Option<String>>>,
}

impl std::fmt::Debug for Children {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Children")
            .field("made", &self.made)
            .finish_non_exhaustive()
    }
}

/// Starts drawing views over `window`'s page, its pages on the daemon at `origin`, their web data in `store`.
pub fn start(views: &SharedViews, window: &WebviewWindow, origin: String, store: [u8; 16]) {
    let engine = Children {
        window: window.clone(),
        store,
        origin: origin.clone(),
        made: 0,
        focus: Arc::default(),
    };
    *views.lock().unwrap_or_else(PoisonError::into_inner) = Some(Views::new(engine, origin));
}

/// The window's handling of a navigation to `url`: a message of its page's script signed with `nonce` goes to the
/// views, and every navigation to [`SCHEME`] is cancelled (`Some(false)`); `None` for any other URL.
pub fn on_navigation(views: &SharedViews, url: &Url, nonce: &str) -> Option<bool> {
    if url.scheme() != SCHEME {
        return None;
    }
    let message = posted(url, nonce);
    let mut views = views.lock().unwrap_or_else(PoisonError::into_inner);
    match (message, views.as_mut()) {
        (
            Some(Message::Slots {
                slots,
                setups,
                viewport_width,
            }),
            Some(views),
        ) => {
            let zoom = views.engine().zoom(viewport_width);
            views.sync(&slots, setups, zoom);
        }
        (Some(Message::Command { id, command }), Some(views)) => views.command(&id, command),
        (Some(Message::Focus { id, focus }), Some(views)) => views.focus(&id, focus),
        (Some(Message::Post { id, json }), Some(views)) => views.post(&id, &json),
        _ => {}
    }
    Some(false)
}

impl Children {
    /// The page zoom: the window's page is as wide as the window, `viewport_width` CSS pixels.
    fn zoom(&self, viewport_width: f64) -> f64 {
        let width = self
            .window
            .inner_size()
            .ok()
            .zip(self.window.scale_factor().ok())
            .map(|(size, scale)| size.to_logical::<f64>(scale).width);
        match width {
            Some(width) if viewport_width > 0.0 => width / viewport_width,
            _ => 1.0,
        }
    }

    /// Runs `js` in the window's page.
    fn tell(window: &WebviewWindow, js: String) {
        if let Err(error) = window.eval(js) {
            note!("omfp desktop: cannot tell the page about a web view: {error}");
        }
    }

    /// The view of `label` no longer has the focus; another view keeps it.
    fn forget(focus: &Mutex<Option<String>>, label: &str) {
        let mut focus = focus.lock().unwrap_or_else(PoisonError::into_inner);
        if focus.as_deref() == Some(label) {
            *focus = None;
        }
    }
}

impl Engine for Children {
    type View = Webview;

    /// A link to a new window opens in the view itself (UI-684), or goes to the widget when it opens new windows itself
    /// (UI-696); the page gets its widget's scripts and channel (UI-687).
    fn open(&mut self, id: &str, url: &str, setup: &Setup, key: &str) -> Option<Webview> {
        let url = Url::parse(url).ok()?;
        let Some(parent) = self.window.app_handle().get_window(self.window.label()) else {
            note!("omfp desktop: no web view, the window is gone");
            return None;
        };
        self.made += 1;
        let label = format!("{}-web-view-{}", self.window.label(), self.made);
        let (window, placeholder) = (self.window.clone(), id.to_owned());
        let app = self.window.app_handle().clone();
        let own = label.clone();
        let (messages, origin) = ((self.window.clone(), id.to_owned()), self.origin.clone());
        let (focus, focus_label) = (Arc::clone(&self.focus), label.clone());
        let new_window_origin = self.origin.clone();
        let (opener, opened, windows) = (self.window.clone(), id.to_owned(), setup.windows);
        let mut builder = WebviewBuilder::new(&label, WebviewUrl::External(url))
            .profile_identifier(self.store)
            // UI-684: no permission. Wry grants a request nobody answers, and the app may hold the microphone for live
            // voice (UI-251).
            .on_permission_request(|_, _| PermissionResponse::Deny)
            // Every load of the page or its frames, a redirect or a link included, keeps to what a view may show;
            // the page's posts to its widget come this way too.
            .on_navigation(move |url| {
                match page_post(url) {
                    Some(PagePost::Message(json)) if json.len() <= MAX_PAGE_MESSAGE => {
                        Self::tell(&messages.0, message_call(&messages.1, &json));
                    }
                    Some(PagePost::Location(address)) => Self::tell(
                        &messages.0,
                        navigated_call(&messages.1, &address, None, None),
                    ),
                    Some(PagePost::Message(_)) => {}
                    Some(PagePost::Focus(focused)) => {
                        if focused {
                            *focus.lock().unwrap_or_else(PoisonError::into_inner) =
                                Some(focus_label.clone());
                        } else {
                            Self::forget(&focus, &focus_label);
                        }
                        Self::tell(&messages.0, focused_call(&messages.1, focused));
                    }
                    None => return view_loads(url, &origin),
                }
                false
            })
            .on_page_load(move |_, payload| {
                if payload.event() == PageLoadEvent::Finished {
                    Self::tell(
                        &window,
                        navigated_call(&placeholder, payload.url().as_str(), None, None),
                    );
                    Self::tell(&window, loaded_call(&placeholder));
                }
            })
            // WKWebView asks only for the new windows it lets through: a script's `window.open` without a user's
            // gesture never gets here, so every request here counts as the user's (UI-696).
            .on_new_window(move |url, _| {
                if windows && shows(&url, &new_window_origin) {
                    Self::tell(&opener, opened_call(&opened, url.as_str(), true, None));
                } else if shows(&url, &new_window_origin)
                    && let Some(view) = app.get_webview(&own)
                    && let Err(error) = view.navigate(url)
                {
                    note!("omfp desktop: a web view cannot open a link: {error}");
                }
                NewWindowResponse::Deny
            });
        builder = builder.initialization_script(location_script());
        if setup.channel {
            builder = builder.initialization_script(channel_script(Transport::Frames, key));
        }
        for script in &setup.scripts {
            builder = builder.initialization_script(script);
        }
        match parent.add_child(
            builder,
            LogicalPosition::new(0.0, 0.0),
            LogicalSize::new(1.0, 1.0),
        ) {
            Ok(view) => {
                if let Err(error) = view.hide() {
                    note!("omfp desktop: cannot hide a new web view: {error}");
                }
                Some(view)
            }
            Err(error) => {
                note!("omfp desktop: no web view: {error}");
                None
            }
        }
    }

    fn load(&self, view: &Webview, url: &str) {
        if let Ok(url) = Url::parse(url)
            && let Err(error) = view.navigate(url)
        {
            note!("omfp desktop: a web view cannot load its page: {error}");
        }
    }

    fn current(&self, view: &Webview) -> Option<String> {
        view.url().ok().map(String::from)
    }

    fn place(&self, view: &Webview, at: Placement) {
        let placed = view
            .set_position(LogicalPosition::new(at.x, at.y))
            .and_then(|()| view.set_size(LogicalSize::new(at.width, at.height)));
        if let Err(error) = placed {
            note!("omfp desktop: cannot place a web view: {error}");
        }
    }

    fn show(&self, view: &Webview) {
        if let Err(error) = view.show() {
            note!("omfp desktop: cannot show a web view: {error}");
        }
    }

    fn hide(&self, view: &Webview) {
        if let Err(error) = view.hide() {
            note!("omfp desktop: cannot hide a web view: {error}");
        }
    }

    /// No capture: the view hides.
    fn freeze(&self, view: &Webview, _: &str, _: &Arc<AtomicU64>, _: u64) {
        self.hide(view);
    }

    fn thaw(&self, _: &str) {}

    fn act(&self, view: &Webview, command: Command) {
        let done = match command {
            Command::Reload => view.reload(),
            Command::Back => view.eval("history.back()"),
            Command::Forward => view.eval("history.forward()"),
        };
        if let Err(error) = done {
            note!("omfp desktop: a web view cannot {command:?}: {error}");
        }
    }

    /// The view has the focus from now on, whether or not its page can report it (UI-686: a page whose CSP forbids
    /// frames cannot), and no other view has it.
    fn focus(&self, view: &Webview) {
        match view.set_focus() {
            Ok(()) => {
                *self.focus.lock().unwrap_or_else(PoisonError::into_inner) =
                    Some(view.label().to_owned());
            }
            Err(error) => note!("omfp desktop: a web view cannot take the focus: {error}"),
        }
    }

    fn blur(&self, view: &Webview) {
        if let Err(error) = AsRef::<Webview>::as_ref(&self.window).set_focus() {
            note!("omfp desktop: the window's page cannot take the focus back: {error}");
        }
        // Its page says so too, but later: until then, a second release must not take the focus again.
        Self::forget(&self.focus, view.label());
    }

    fn focused(&self, view: &Webview) -> bool {
        self.focus
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .as_deref()
            == Some(view.label())
    }

    fn run(&self, view: &Webview, js: &str) {
        if let Err(error) = view.eval(js) {
            note!("omfp desktop: cannot hand a web view's page its widget's message: {error}");
        }
    }

    fn close(&self, view: Webview) {
        Self::forget(&self.focus, view.label());
        if let Err(error) = view.close() {
            note!("omfp desktop: cannot close a web view: {error}");
        }
    }

    /// No view waits for a placeholder: a page's new window makes none here.
    fn adopt(&mut self, _: &str, _: &str) -> Option<(Webview, String)> {
        None
    }

    fn closed(&self, id: &str) {
        Self::tell(&self.window, closed_call(id));
    }
}
