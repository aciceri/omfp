// UI-2120. Keep only the sign-in site's origin. The server issues a fresh challenge on every retry.
import Foundation

public struct SignInFlow: Sendable {
    public struct Attempt: Equatable, Sendable {
        fileprivate let id = UUID()
        fileprivate let site: ServerAddress
        public let isPrivate: Bool
    }

    private enum State: Sendable {
        case idle, active(Attempt), unfinished(ServerAddress), browserOnce(ServerAddress)
    }
    private var state: State = .idle

    public init() {}

    public var retrySite: ServerAddress? {
        guard case .unfinished(let site) = state else { return nil }
        return site
    }

    public mutating func retryInBrowser() {
        if let retrySite { state = .browserOnce(retrySite) }
    }

    public mutating func begin(at site: ServerAddress) -> Attempt? {
        let isPrivate: Bool
        switch state {
        case .active: return nil
        case .browserOnce(let expected): isPrivate = site != expected
        case .idle, .unfinished: isPrivate = true
        }
        let attempt = Attempt(site: site, isPrivate: isPrivate)
        state = .active(attempt)
        return attempt
    }

    public mutating func finish(_ attempt: Attempt, succeeded: Bool) -> Bool {
        guard case .active(let current) = state, current == attempt else { return false }
        state = succeeded ? .idle : .unfinished(attempt.site)
        return true
    }

    public mutating func reset() { state = .idle }
}
