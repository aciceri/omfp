import Foundation

/// The origin of one omfp server, as its owner typed it. HTTPS, or HTTP on this device alone.
public struct ServerAddress: Equatable, Sendable {
    public let origin: URL

    public enum Problem: Error, Equatable {
        case empty, notAnAddress, notSecure, holdsCredentials
    }

    /// Accepts `omfp.example`, `https://omfp.example/any/page#anything`; only the origin is kept, so a pasted link
    /// never leaves a token in the settings.
    public init(typed: String) throws(Problem) {
        let text = typed.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { throw .empty }
        let full = text.contains("://") ? text : "https://" + text
        guard let parts = URLComponents(string: full), let scheme = parts.scheme?.lowercased(),
              let host = parts.host?.lowercased(), !host.isEmpty, !host.contains("%")
        else { throw .notAnAddress }
        guard parts.user == nil, parts.password == nil else { throw .holdsCredentials }
        let loopback = ["localhost", "127.0.0.1", "[::1]"].contains(host)
        guard scheme == "https" || scheme == "http" else { throw .notAnAddress }
        guard scheme == "https" || loopback else { throw .notSecure }
        var kept = URLComponents()
        kept.scheme = scheme
        kept.host = host
        kept.port = parts.port == (scheme == "https" ? 443 : 80) ? nil : parts.port
        kept.path = "/"
        guard let origin = kept.url else { throw .notAnAddress }
        self.origin = origin
    }

    /// Whether `url` belongs to this server. Anything that does not parse as one does not.
    public func holds(_ url: URL) -> Bool {
        guard ["http", "https"].contains(url.scheme?.lowercased()), url.user == nil, url.password == nil,
              let host = url.host(percentEncoded: true), let port = url.port.map(String.init)
        else {
            return (try? ServerAddress(typed: url.absoluteString)) == self
        }
        return (try? ServerAddress(typed: "\(url.scheme ?? "")://\(host):\(port)")) == self
    }

    /// Where the sign-in window sends the person back to: `omfp:///path?query` names a page of this server and can
    /// name nothing else. The page itself checks that this app began the sign-in.
    public func page(returned: URL) -> URL? {
        guard let parts = URLComponents(url: returned, resolvingAgainstBaseURL: false),
              parts.scheme == ServerAddress.returnScheme, (parts.host ?? "").isEmpty,
              parts.percentEncodedPath.hasPrefix("/"), !parts.percentEncodedPath.hasPrefix("//"),
              !parts.percentEncodedPath.contains("\\"), parts.fragment == nil,
              var page = URLComponents(url: origin, resolvingAgainstBaseURL: false)
        else { return nil }
        page.percentEncodedPath = parts.percentEncodedPath
        page.percentEncodedQuery = parts.percentEncodedQuery
        guard let url = page.url, holds(url) else { return nil }
        return url
    }

    public static let returnScheme = "omfp"
}

/// What to do with a page the web view wants to show.
public enum Route: Equatable, Sendable {
    case here
    /// The server sent the person elsewhere, which is how it asks for a sign-in.
    case signIn
    /// A link the person followed out of omfp.
    case browser
    case refuse
}

extension ServerAddress {
    /// - Parameters:
    ///   - mainFrame: whether the whole window would change; `false` for a frame in the page, `nil` for a new window.
    ///   - loading: whether a page of this server was being opened, so that leaving it is a redirect.
    ///   - tapped: whether the person followed a link.
    public func route(_ url: URL, mainFrame: Bool?, loading: Bool, tapped: Bool) -> Route {
        let scheme = url.scheme?.lowercased() ?? ""
        switch mainFrame {
        case .some(false): return .here
        case .none: return ["http", "https", "mailto"].contains(scheme) ? .browser : .refuse
        case .some(true):
            if holds(url) || url.absoluteString == "about:blank" { return .here }
            if scheme == "https" { return loading || !tapped ? .signIn : .browser }
            return tapped && ["http", "mailto"].contains(scheme) ? .browser : .refuse
        }
    }
}
