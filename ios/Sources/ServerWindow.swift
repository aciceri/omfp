import AuthenticationServices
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

    private let server: ServerAddress
    @ObservationIgnored private var loading = false
    @ObservationIgnored private var session: ASWebAuthenticationSession?
    @ObservationIgnored private var colour: NSKeyValueObservation?

    init(server: ServerAddress) {
        self.server = server
        let configuration = WKWebViewConfiguration()
        configuration.allowsInlineMediaPlayback = true
        configuration.mediaTypesRequiringUserActionForPlayback = []
        view = WKWebView(frame: .zero, configuration: configuration)
        super.init()
        view.navigationDelegate = self
        view.uiDelegate = self
        view.scrollView.contentInsetAdjustmentBehavior = .never
        #if DEBUG
        view.isInspectable = true
        #endif
        // The page's own colour continues behind the clock and the home bar.
        colour = view.observe(\.underPageBackgroundColor, options: [.initial, .new]) { [weak self] view, _ in
            MainActor.assumeIsolated { self?.background = view.underPageBackgroundColor ?? .systemBackground }
        }
        open(server.origin)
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
    /// A new window: a link meant for the browser.
    func webView(
        _: WKWebView, createWebViewWith _: WKWebViewConfiguration, for action: WKNavigationAction,
        windowFeatures _: WKWindowFeatures
    ) -> WKWebView? {
        if let url = action.request.url,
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
        var parts = URLComponents()
        parts.scheme = origin.protocol
        parts.host = origin.host
        parts.port = origin.port == 0 ? nil : origin.port
        return parts.url.map(server.holds) == true ? .grant : .deny
    }
}

extension ServerWindow: ASWebAuthenticationPresentationContextProviding {
    func presentationAnchor(for _: ASWebAuthenticationSession) -> ASPresentationAnchor {
        view.window ?? ASPresentationAnchor()
    }
}
