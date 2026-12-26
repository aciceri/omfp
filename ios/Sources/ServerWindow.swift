import AuthenticationServices
import GameController
import OmfpAddress
import OSLog
import UIKit
import WebKit

private let log = Logger(subsystem: "omfp", category: "window")

/// One web view on one server, and the system's sign-in window when that server sends the person elsewhere.
///
/// The sign-in runs in `ASWebAuthenticationSession`: passkeys work there for any site, and this app cannot see what is
/// typed. The server ends it by opening `omfp:///path?query`, which is then opened in the web view. The secret half of
/// the sign-in stays in the web view's cookie, so the answer is worthless to anybody else (as PKCE, RFC 8252).
///
/// The page and the window tell each other what neither sees alone (`ui/packages/app/src/sdk/ios-app.ts`): the window
/// sets `window.omfpIos`, the page posts its place to `omfpPlace`.
@MainActor @Observable
final class ServerWindow: NSObject {
    struct Problem: Equatable {
        let title: String
        let detail: String
        let icon: String
        let action: String
    }

    let view: WKWebView
    private(set) var problem: Problem?
    private(set) var background = UIColor.systemBackground
    /// The chat's name, which tells the windows of an iPad apart.
    private(set) var title = ""

    private let server: ServerAddress
    /// Opens a place in a window of its own; none on an iPhone.
    @ObservationIgnored private let openWindow: ((Place) -> Void)?
    @ObservationIgnored private let moved: (Place) -> Void
    private var place: Place?
    @ObservationIgnored private var loading = false
    @ObservationIgnored
    private var hiddenBars: [(UIView, (leading: [UIBarButtonItemGroup], trailing: [UIBarButtonItemGroup]))] = []
    @ObservationIgnored private var onScreenKeyboard = false
    @ObservationIgnored private var session: ASWebAuthenticationSession?
    @ObservationIgnored private var colour: NSKeyValueObservation?
    @ObservationIgnored private var name: NSKeyValueObservation?

    init(
        server: ServerAddress, place: WindowPlace?, openWindow: ((Place) -> Void)?, moved: @escaping (Place) -> Void
    ) {
        self.server = server
        self.openWindow = openWindow
        self.moved = moved
        self.place = place.flatMap { $0.origin == server.origin ? $0.place : nil }
        let configuration = WKWebViewConfiguration()
        configuration.allowsInlineMediaPlayback = true
        configuration.mediaTypesRequiringUserActionForPlayback = []
        view = WKWebView(frame: .zero, configuration: configuration)
        super.init()
        view.navigationDelegate = self
        view.uiDelegate = self
        view.scrollView.contentInsetAdjustmentBehavior = .never
        configuration.userContentController.add(PlaceListener(self), name: PlaceListener.name)
        for change in [
            Notification.Name.GCKeyboardDidConnect, .GCKeyboardDidDisconnect, UIResponder.keyboardDidShowNotification,
            UIResponder.keyboardDidHideNotification,
        ] {
            NotificationCenter.default.addObserver(
                self, selector: #selector(keyboardChanged), name: change, object: nil)
        }
        #if DEBUG
        view.isInspectable = true
        #endif
        // The page's own colour continues behind the clock and the home bar.
        colour = view.observe(\.underPageBackgroundColor, options: [.initial, .new]) { [weak self] view, _ in
            MainActor.assumeIsolated { self?.background = view.underPageBackgroundColor ?? .systemBackground }
        }
        name = view.observe(\.title, options: [.new]) { [weak self] view, _ in
            MainActor.assumeIsolated { self?.title = (view.title ?? "").replacing(#/ — omfp$/#, with: "") }
        }
        open(server.page(at: place))
    }

    @objc private func keyboardChanged(_ change: Notification) {
        if let frame = change.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? CGRect {
            // The bar an iPad floats for a hardware keyboard counts as a keyboard too, a low one.
            onScreenKeyboard = change.name == UIResponder.keyboardDidShowNotification && frame.height >= 150
        }
        tellPage()
    }

    /// An iPad's page cannot see a hardware keyboard, nor whether a new window would open here.
    private func tellPage() {
        guard let url = view.url, server.holds(url) else { return }
        // Whoever has the on-screen keyboard up types on that one: some things that are no keyboard say they are.
        let keyboard = GCKeyboard.coalesced != nil && !onScreenKeyboard
        showShortcutBar(!keyboard)
        view.evaluateJavaScript(
            """
            window.omfpIos = { keyboard: \(keyboard), windows: \(openWindow != nil) };
            window.dispatchEvent(new Event("omfp-ios-changed"));
            """)
    }

    /// With a hardware keyboard an iPad floats a bar of field arrows over every window that types, and the page loses
    /// that strip. Over the on-screen keyboard the bar costs nothing, so it comes back when the keyboard is detached.
    private func showShortcutBar(_ show: Bool) {
        if show {
            for (editor, bar) in hiddenBars {
                editor.inputAssistantItem.leadingBarButtonGroups = bar.leading
                editor.inputAssistantItem.trailingBarButtonGroups = bar.trailing
            }
            hiddenBars = []
        } else if hiddenBars.isEmpty {
            // The web view's editor is one of its scroll view's own views.
            hiddenBars = ([view] + view.scrollView.subviews).map { editor in
                let item = editor.inputAssistantItem
                defer { (item.leadingBarButtonGroups, item.trailingBarButtonGroups) = ([], []) }
                return (editor, (item.leadingBarButtonGroups, item.trailingBarButtonGroups))
            }
        }
    }

    fileprivate func heard(_ message: WKScriptMessage) {
        guard message.frameInfo.isMainFrame, holds(message.frameInfo.securityOrigin) else { return }
        guard let place = Place(message: message.body) else {
            log.error("the page told a place this app does not know")
            return
        }
        self.place = place
        moved(place)
    }

    /// Opens another window on this one's chat; none on an iPhone, nor before omfp told where it is.
    var openAnother: (() -> Void)? {
        guard let openWindow, let place else { return nil }
        return { openWindow(place) }
    }

    /// The person asked for the page again. One that is up comes back to its own chat by itself.
    func reload() {
        guard problem == nil, view.url != nil else { return recover() }
        loading = true
        view.reload()
    }

    func recover() {
        problem = nil
        open(server.origin)
    }

    /// Back in front: a page that failed while the phone was offline is tried again. A page that is up reconnects by
    /// itself.
    func shown() {
        if problem?.title == Self.unreachableTitle { recover() }
    }

    private func open(_ url: URL) {
        loading = true
        view.load(URLRequest(url: url))
    }

    private func signIn(at url: URL) {
        guard session == nil else { return }
        let session = ASWebAuthenticationSession(
            url: url, callback: .customScheme(ServerAddress.returnScheme)
        ) { [weak self] returned, error in
            Task { @MainActor in self?.signedIn(returned, error) }
        }
        session.presentationContextProvider = self
        // Nothing of the sign-in is shared with or left in Safari: an unfinished one there would answer this one.
        session.prefersEphemeralWebBrowserSession = true
        self.session = session
        if !session.start() { signedIn(nil, nil) }
    }

    private func signedIn(_ returned: URL?, _ error: (any Error)?) {
        guard session != nil else { return }
        session = nil
        if let returned, let page = server.page(returned: returned) {
            problem = nil
            open(page)
            return
        }
        let cancelled = (error as? ASWebAuthenticationSessionError)?.code == .canceledLogin
        // The address the server answered with holds a one-time code, so it is not logged.
        log.error("sign-in ended without a page; cancelled: \(cancelled), answered: \(returned != nil)")
        problem = Problem(
            title: "Not signed in",
            detail: cancelled
                ? "You closed the sign-in window. Your chats are still on your server."
                : "Your server did not finish the sign-in. Try once more.",
            icon: "person.crop.circle.badge.exclamationmark", action: "Sign in")
    }

    private static let unreachableTitle = "Cannot reach your omfp"

    private func failed(_ error: any Error) {
        loading = false
        let cause = error as NSError
        // A load this app itself stopped to open the sign-in or a link.
        if cause.domain == NSURLErrorDomain && cause.code == NSURLErrorCancelled { return }
        if cause.domain == "WebKitErrorDomain" && cause.code == 102 { return }
        log.error("load failed: \(cause.domain, privacy: .public) \(cause.code)")
        problem = Problem(
            title: Self.unreachableTitle,
            detail: "\(server.origin.host() ?? "The server") did not answer: \(cause.localizedDescription)",
            icon: "wifi.exclamationmark", action: "Try again")
    }
}

extension ServerWindow: WKNavigationDelegate {
    func webView(_: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
        guard let url = action.request.url else { return .cancel }
        let mainFrame = action.targetFrame?.isMainFrame
        let route = server.route(
            url, mainFrame: mainFrame, loading: loading, tapped: action.navigationType == .linkActivated)
        if mainFrame == true { loading = route == .here }
        switch route {
        case .here: return .allow
        case .signIn: signIn(at: url)
        case .browser: await UIApplication.shared.open(url)
        case .refuse: log.notice("refused a page with scheme \(url.scheme ?? "none", privacy: .public)")
        }
        return .cancel
    }

    func webView(_: WKWebView, didCommit _: WKNavigation!) {
        loading = false
        problem = nil
        tellPage()
    }

    func webView(_: WKWebView, didFailProvisionalNavigation _: WKNavigation!, withError error: any Error) { failed(error) }
    func webView(_: WKWebView, didFail _: WKNavigation!, withError error: any Error) { failed(error) }

    /// iOS ends the page's process when memory is short; omfp resumes where it was.
    func webViewWebContentProcessDidTerminate(_ view: WKWebView) {
        log.notice("the page's process ended; reloading")
        loading = true
        view.reload()
    }
}

extension ServerWindow: WKUIDelegate {
    /// A new window: omfp on another chat, or a link meant for the browser.
    func webView(
        _: WKWebView, createWebViewWith _: WKWebViewConfiguration, for action: WKNavigationAction,
        windowFeatures _: WKWindowFeatures
    ) -> WKWebView? {
        if let openWindow, let place = action.request.url.flatMap(server.place(opened:)) {
            openWindow(place)
        } else if let url = action.request.url,
           server.route(url, mainFrame: nil, loading: false, tapped: true) == .browser {
            UIApplication.shared.open(url)
        }
        return nil
    }

    /// The person is asked by iOS once for the app; this server's own page is not asked about again.
    func webView(
        _: WKWebView, decideMediaCapturePermissionsFor origin: WKSecurityOrigin, initiatedBy _: WKFrameInfo,
        type _: WKMediaCaptureType
    ) async -> WKPermissionDecision {
        holds(origin) ? .grant : .deny
    }

    private func holds(_ origin: WKSecurityOrigin) -> Bool {
        var parts = URLComponents()
        parts.scheme = origin.protocol
        parts.host = origin.host
        parts.port = origin.port == 0 ? nil : origin.port
        return parts.url.map(server.holds) == true
    }
}

/// Hears the page without keeping its window alive, as the web view would.
private final class PlaceListener: NSObject, WKScriptMessageHandler {
    static let name = "omfpPlace"
    private weak var window: ServerWindow?
    init(_ window: ServerWindow) { self.window = window }
    func userContentController(_: WKUserContentController, didReceive message: WKScriptMessage) {
        window?.heard(message)
    }
}

extension ServerWindow: ASWebAuthenticationPresentationContextProviding {
    func presentationAnchor(for _: ASWebAuthenticationSession) -> ASPresentationAnchor {
        view.window ?? ASPresentationAnchor()
    }
}
