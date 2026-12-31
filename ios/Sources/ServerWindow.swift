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
/// sets `window.omfpIos`, the page posts its place and connection state (UI-2112, UI-2118). UI-2120 handles retries.
@MainActor @Observable
final class ServerWindow: NSObject {
    struct Problem: Equatable {
        enum Kind { case signIn, unreachable }
        let kind: Kind
        let title: String
        let detail: String
        let icon: String
        let action: String
    }

    let view: WKWebView
    private(set) var problem: Problem?
    private(set) var connection: TabConnection?
    private(set) var background = UIColor.systemBackground
    /// The chat's name, which tells the windows of an iPad apart.
    private(set) var title = ""

    private let server: ServerAddress
    /// Opens a place in a window of its own; none on an iPhone.
    @ObservationIgnored private let openWindow: ((Place) -> Void)?
    @ObservationIgnored private let showServers: () -> Void
    private(set) var place: Place?
    @ObservationIgnored private var selected: Bool
    private(set) var loading = false
    @ObservationIgnored private var onScreenKeyboard = false
    @ObservationIgnored private var session: ASWebAuthenticationSession?
    private var signInFlow = SignInFlow()
    @ObservationIgnored private var colour: NSKeyValueObservation?
    @ObservationIgnored private var name: NSKeyValueObservation?

    // The first slot keeps the app's original store on upgrade. Cookies are scoped to hosts, not ports,
    // so the second slot needs its own persistent store even when both addresses have the same hostname.
    private static let secondStore = WKWebsiteDataStore(
        forIdentifier: UUID(uuid: (0x13, 0x44, 0x97, 0xae, 0xcb, 0x69, 0x41, 0x7d,
                                   0xb9, 0xfa, 0xc3, 0x73, 0x67, 0x42, 0x26, 0xf0)))

    init(tab: ServerTab, place: WindowPlace?, selected: Bool, showServers: @escaping () -> Void,
         openWindow: ((Place) -> Void)?) {
        let server = tab.server
        self.server = server
        self.openWindow = openWindow
        self.showServers = showServers
        self.selected = selected
        self.place = place.flatMap { $0.origin == server.origin ? $0.place : nil }
        let configuration = WKWebViewConfiguration()
        if tab.slot == .second { configuration.websiteDataStore = Self.secondStore }
        configuration.allowsInlineMediaPlayback = true
        configuration.mediaTypesRequiringUserActionForPlayback = []
        view = BarlessWebView(frame: .zero, configuration: configuration)
        super.init()
        view.navigationDelegate = self
        view.uiDelegate = self
        view.scrollView.contentInsetAdjustmentBehavior = .never
        let listener = PageListener(self)
        configuration.userContentController.add(listener, name: PageListener.place)
        configuration.userContentController.add(listener, name: PageListener.connection)
        configuration.userContentController.add(listener, name: PageListener.servers)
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
        view.evaluateJavaScript(
            """
            window.omfpIos = { keyboard: \(keyboard), windows: \(openWindow != nil) };
            window.dispatchEvent(new Event("omfp-ios-changed"));
            """)
    }

    fileprivate func heard(_ message: WKScriptMessage) {
        guard message.frameInfo.isMainFrame, holds(message.frameInfo.securityOrigin) else { return }
        if message.name == PageListener.servers {
            if message.body as? String == "show" { requestServers() }
            return
        }
        if message.name == PageListener.connection {
            if let state = TabConnection(message: message.body) { connection = state }
            return
        }
        guard message.name == PageListener.place else { return }
        guard let place = Place(message: message.body) else {
            log.error("the page told a place this app does not know")
            return
        }
        self.place = place
    }

    func requestServers() {
        guard selected, session == nil else { return }
        showServers()
    }

    /// Opens another window on this one's chat; none on an iPhone, nor before omfp told where it is.
    var openAnother: (() -> Void)? {
        guard selected, let openWindow, let place else { return nil }
        return { openWindow(place) }
    }

    /// The person asked for the page again. One that is up comes back to its own chat by itself.
    func reload() {
        guard session == nil else { return }
        guard problem == nil, view.url != nil else { return recover() }
        signInFlow.reset()
        loading = true
        connection = .connecting
        view.reload()
    }

    var retryHost: String? { signInFlow.retrySite?.origin.host(percentEncoded: true) }

    func recover(usingBrowser: Bool = false) {
        guard session == nil else { return }
        if usingBrowser { signInFlow.retryInBrowser() }
        else { signInFlow.reset() }
        problem = nil
        open(server.page(at: place.map { server.at($0) }))
    }

    /// Keep both documents alive. Only the visible one may take input, record or present other windows.
    func select(_ now: Bool) {
        guard now != selected else { return }
        selected = now
        if now {
            shown()
        } else {
            view.endEditing(true)
            signInFlow.reset()
            if let signIn = session {
                session = nil
                signIn.cancel()
                needsSignIn()
            }
            if view.microphoneCaptureState != .none { view.setMicrophoneCaptureState(.none) }
            if view.cameraCaptureState != .none { view.setCameraCaptureState(.none) }
        }
    }

    func close() {
        select(false)
        session = nil
        view.navigationDelegate = nil
        view.uiDelegate = nil
        view.stopLoading()
        // stopLoading cancels navigation, but a committed document can keep its socket until WebKit releases it.
        // Only explicit removal ends the document. Switching tabs never takes this path.
        view.loadHTMLString("", baseURL: nil)
    }

    /// Back in front: a page that failed while the phone was offline is tried again. A page that is up reconnects by
    /// itself.
    func shown() {
        guard selected else { return }
        if problem?.kind == .unreachable { return recover() }
        if problem == nil, let url = view.url, server.holds(url) {
            view.evaluateJavaScript("window.dispatchEvent(new Event('omfp-shown'))")
        }
    }

    private func open(_ url: URL) {
        loading = true
        connection = .connecting
        view.load(URLRequest(url: url))
    }

    private func needsSignIn() {
        problem = Problem(
            kind: .signIn, title: "Sign in to continue",
            detail: "This server needs you to sign in again. Your chats are still on the server.",
            icon: "person.crop.circle", action: "Sign in")
    }

    private func signIn(at url: URL) {
        guard session == nil else { return }
        guard selected, view.window != nil,
              let site = try? ServerAddress(typed: url.absoluteString),
              let attempt = signInFlow.begin(at: site)
        else { return needsSignIn() }
        let session = ASWebAuthenticationSession(
            url: url, callback: .customScheme(ServerAddress.returnScheme)
        ) { [weak self] returned, error in
            Task { @MainActor in self?.signedIn(attempt, returned, error) }
        }
        session.presentationContextProvider = self
        // Only an explicit retry at the same site may use the browser's existing sign-in.
        session.prefersEphemeralWebBrowserSession = attempt.isPrivate
        self.session = session
        if !session.start() { signedIn(attempt, nil, nil) }
    }

    private func signedIn(_ attempt: SignInFlow.Attempt, _ returned: URL?, _ error: (any Error)?) {
        let page = returned.flatMap(server.page(returned:))
        guard selected, signInFlow.finish(attempt, succeeded: page != nil) else { return }
        session = nil
        if let page {
            problem = nil
            open(page)
            return
        }
        let cancelled = (error as? ASWebAuthenticationSessionError)?.code == .canceledLogin
        // The address the server answered with holds a one-time code, so it is not logged.
        if !cancelled {
            let code = (error as NSError?)?.code
            log.error("sign-in ended without a valid page; answered: \(returned != nil), system error: \(code.map(String.init) ?? "unavailable")")
        }
        problem = Problem(
            kind: .signIn,
            title: "Not signed in",
            detail: cancelled
                ? "Your chats are still on the server. Try again privately or use your browser’s sign-in."
                : "Sign-in didn’t finish. Your chats are still on the server. Try again or use your browser’s sign-in.",
            icon: "person.crop.circle.badge.exclamationmark", action: "Try again privately")
    }

    private func failed(_ error: any Error) {
        let cause = error as NSError
        // A cancelled redirect can finish after the system browser already returned its replacement.
        if cause.domain == NSURLErrorDomain && cause.code == NSURLErrorCancelled { return }
        if cause.domain == "WebKitErrorDomain" && cause.code == 102 { return }
        loading = false
        log.error("load failed: \(cause.domain, privacy: .public) \(cause.code)")
        problem = Problem(
            kind: .unreachable, title: "Cannot reach your omfp",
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
        case .browser: if selected { await UIApplication.shared.open(url) }
        case .refuse:
            // The server redirected the embedded browser back to the app again. Never replay a one-time reply.
            if mainFrame == true, url.scheme == ServerAddress.returnScheme { needsSignIn() }
            else { log.notice("refused a page with scheme \(url.scheme ?? "none", privacy: .public)") }
        }
        return .cancel
    }

    func webView(_: WKWebView, didCommit _: WKNavigation!) {
        loading = false
        // An older page sends no status. Loading a document alone does not establish a live socket.
        connection = nil
        problem = nil
        tellPage()
    }

    func webView(_: WKWebView, didFailProvisionalNavigation _: WKNavigation!, withError error: any Error) { failed(error) }
    func webView(_: WKWebView, didFail _: WKNavigation!, withError error: any Error) { failed(error) }

    /// iOS ends the page's process when memory is short; omfp resumes where it was.
    func webViewWebContentProcessDidTerminate(_ view: WKWebView) {
        log.notice("the page's process ended; reloading")
        recover()
    }
}

extension ServerWindow: WKUIDelegate {
    /// A new window: omfp on another chat, or a link meant for the browser.
    func webView(
        _: WKWebView, createWebViewWith _: WKWebViewConfiguration, for action: WKNavigationAction,
        windowFeatures _: WKWindowFeatures
    ) -> WKWebView? {
        guard selected else { return nil }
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
        selected && holds(origin) ? .grant : .deny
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
private final class PageListener: NSObject, WKScriptMessageHandler {
    static let place = "omfpPlace"
    static let connection = "omfpConnection"
    static let servers = "omfpServers"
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
