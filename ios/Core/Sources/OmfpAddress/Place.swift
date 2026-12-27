import Foundation

/// Where a window of omfp is: at a chat, or at the new chat of a workspace. omfp tells it (UI-2112) and opens on it.
public enum Place: Codable, Hashable, Sendable {
    case thread(String)
    case workspace(String)

    /// What omfp posts to `omfpPlace`: `{ thread: "…" }` or `{ workspace: "…" }`. Anything else is no place.
    public init?(message: Any) {
        guard let fields = message as? [String: Any], fields.count == 1, let (kind, id) = fields.first,
              let id = id as? String
        else { return nil }
        self.init(kind: kind, id: id)
    }

    private init?(kind: String, id: String) {
        // Longer than any id omfp makes; a window's place is kept by the system.
        guard !id.isEmpty, id.utf8.count <= 256 else { return nil }
        switch kind {
        case "thread": self = .thread(id)
        case "workspace": self = .workspace(id)
        default: return nil
        }
    }

    /// The fragment omfp opens on: `thread=…` or `workspace=…` (UI-214).
    fileprivate var fragment: String {
        let (kind, id) = switch self {
        case .thread(let id): ("thread", id)
        case .workspace(let id): ("workspace", id)
        }
        let plain = CharacterSet(charactersIn: "-_.~").union(.asciiAlphanumerics)
        // Only a broken surrogate cannot be encoded, and a Swift string holds none.
        return "\(kind)=\(id.addingPercentEncoding(withAllowedCharacters: plain) ?? "")"
    }

    fileprivate init?(fragment: String) {
        let parts = fragment.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
        guard parts.count == 2, !parts[1].contains("&"), let id = String(parts[1]).removingPercentEncoding
        else { return nil }
        self.init(kind: String(parts[0]), id: id)
    }
}

extension CharacterSet {
    fileprivate static let asciiAlphanumerics = CharacterSet(
        charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789")
}

/// A place on one server. The system keeps it for each window, so a window comes back to its own chat.
public struct WindowPlace: Codable, Hashable, Sendable {
    /// The window's own: opening a place always makes a window, though another shows the same chat. The system would
    /// bring that one to the front for an equal value.
    public let window: UUID
    public let origin: URL
    public let place: Place
}

extension ServerAddress {
    /// `window` at `place`; without one, a new window.
    public func at(_ place: Place, window: UUID = UUID()) -> WindowPlace {
        WindowPlace(window: window, origin: origin, place: place)
    }

    /// The page a window opens. A place kept from another server means nothing on this one.
    public func page(at kept: WindowPlace?) -> URL {
        guard let kept, kept.origin == origin, var parts = URLComponents(url: origin, resolvingAgainstBaseURL: false)
        else { return origin }
        parts.percentEncodedFragment = kept.place.fragment
        return parts.url ?? origin
    }

    /// The place a link to a new window names, when it is omfp itself opened on one: `/#thread=…`.
    public func place(opened url: URL) -> Place? {
        guard holds(url), let parts = URLComponents(url: url, resolvingAgainstBaseURL: false),
              ["", "/"].contains(parts.percentEncodedPath), parts.query == nil,
              let fragment = parts.percentEncodedFragment
        else { return nil }
        return Place(fragment: fragment)
    }
}
