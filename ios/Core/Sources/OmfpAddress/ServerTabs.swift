// UI-2118. A tab is identified by its canonical origin and its own persistent WebKit profile.
import Foundation

public struct ServerTab: Hashable, Sendable {
    public enum Slot: Sendable { case first, second }
    public let slot: Slot
    public let server: ServerAddress
    public var address: String { server.origin.absoluteString }
    public var label: String {
        let host = server.origin.host(percentEncoded: true) ?? address
        return host + (server.origin.port.map { ":\($0)" } ?? "")
    }

    /// The system's window value names the selected chat. This scene remembers the other tab's place as well.
    public func restoring(_ window: WindowPlace?, saved: String) -> WindowPlace? {
        if let window, window.origin == server.origin { return window }
        guard !saved.isEmpty, let url = URL(string: saved), let place = server.place(opened: url) else { return nil }
        return server.at(place, window: window?.window ?? UUID())
    }
}

/// Keep the original address in its original slot. A missing or invalid neighbour must never move it to another store.
public struct ServerTabs: Equatable, Sendable {
    public let tabs: [ServerTab]

    public init(address: String, second: String) {
        let first = try? ServerAddress(typed: address)
        let other = try? ServerAddress(typed: second)
        var saved: [ServerTab] = []
        if let first { saved.append(ServerTab(slot: .first, server: first)) }
        if let other, other != first { saved.append(ServerTab(slot: .second, server: other)) }
        tabs = saved
    }

    /// An iPad scene can differ from other windows. On a phone the latest tap wins over a stale system snapshot.
    public func selected(scene: String, restored: WindowPlace?, last: String, multipleWindows: Bool = true) -> ServerTab? {
        let kept = restored?.origin.absoluteString
        let choices = multipleWindows ? [scene, kept, last] : [last, scene, kept]
        for origin in choices.compactMap({ $0 }) {
            if let tab = tabs.first(where: { $0.address == origin }) { return tab }
        }
        return tabs.first
    }

    public enum Opening: Equatable, Sendable {
        case select(ServerTab), add(ServerTab), full
    }

    public func opening(_ server: ServerAddress) -> Opening {
        if let present = tabs.first(where: { $0.server == server }) { return .select(present) }
        guard tabs.count < 2 else { return .full }
        let slot: ServerTab.Slot = tabs.first?.slot == .first ? .second : .first
        return .add(ServerTab(slot: slot, server: server))
    }
}

/// A page can report its own connection state for display. It cannot name a different server or request a switch.
public enum TabConnection: String, Sendable {
    case connecting, connected, reconnecting, unauthenticated, closed
    case versionMismatch = "version_mismatch"

    public init?(message: Any) {
        guard let kind = message as? String, kind.utf8.count <= 16 else { return nil }
        self.init(rawValue: kind)
    }
}
