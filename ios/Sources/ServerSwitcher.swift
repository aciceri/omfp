// UI-2118. Native controls live outside both server pages, including while a page is loading or unreachable.
import OmfpAddress
import SwiftUI

struct ServerSwitcher: View {
    @Binding var place: WindowPlace?
    // The existing Settings address and its WebKit data stay in slot one, including on rollback.
    @AppStorage("address") private var address = ""
    @AppStorage("secondAddress") private var second = ""
    @AppStorage("lastServer") private var last = ""
    @SceneStorage("selectedServer") private var selected = ""
    @SceneStorage("firstPlace") private var firstPlace = ""
    @SceneStorage("secondPlace") private var secondPlace = ""
    @State private var windows: [ServerTab: ServerWindow] = [:]
    @State private var adding = false
    @State private var removing: ServerTab?
    @Environment(\.scenePhase) private var phase
    @Environment(\.supportsMultipleWindows) private var manyWindows
    @Environment(\.openWindow) private var openWindow

    private var saved: ServerTabs { ServerTabs(address: address, second: second) }

    private func selection(in servers: ServerTabs) -> ServerTab? {
        servers.selected(scene: selected, restored: place, last: last, multipleWindows: manyWindows)
    }

    var body: some View {
        let servers = saved
        let current = selection(in: servers)
        let active = current.flatMap { windows[$0] }
        Group {
            if let current {
                VStack(spacing: 0) {
                    bar(servers.tabs, current: current)
                    Divider()
                    ZStack {
                        // Never conditionally unmount a tab on selection. A draft can exist only in the open page.
                        ForEach(servers.tabs, id: \.self) { tab in
                            if let window = windows[tab] {
                                let other = servers.tabs.first { $0 != tab }
                                ServerScreen(window: window, active: tab == current,
                                             alternative: other.map { "Switch to \($0.label)" } ?? "Add Server") {
                                    if let other { select(other) } else { adding = true }
                                }
                                .opacity(tab == current ? 1 : 0)
                                .allowsHitTesting(tab == current)
                                .accessibilityHidden(tab != current)
                                .onChange(of: window.place) { _, value in
                                    if let value { remember(value, on: tab) }
                                }
                            }
                        }
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .background(Color(uiColor: active?.background ?? .systemBackground).ignoresSafeArea(edges: .bottom))
                }
            } else {
                AddressScreen(choose: connect)
            }
        }
        .navigationTitle(active?.title ?? "")
        .focusedSceneValue(\.serverWindow, active)
        .onChange(of: servers, initial: true) { _, now in reconcile(now) }
        .onChange(of: phase) { _, now in if now == .active { active?.shown() } }
        .sheet(isPresented: $adding) {
            AddressScreen(cancel: { adding = false }, choose: connect)
        }
        .alert("Remove Server?", isPresented: Binding(
            get: { removing != nil }, set: { if !$0 { removing = nil } }
        ), presenting: removing) { tab in
            Button("Remove", role: .destructive) { remove(tab) }
            Button("Cancel", role: .cancel) {}
        } message: { tab in
            Text("Close \(tab.label) in every window and remove its address? Chats stay on that server. This does not sign you out.")
        }
    }

    private func bar(_ tabs: [ServerTab], current: ServerTab) -> some View {
        HStack(spacing: 4) {
            ForEach(tabs, id: \.self) { tab in
                let state = ServerIndicator(window: windows[tab])
                let chosen = tab == current
                Button { select(tab) } label: {
                    HStack(spacing: 6) {
                        Image(systemName: state.icon)
                            .foregroundStyle(state.color)
                            .font(.caption)
                        Text(tab.label)
                            .font(.subheadline.weight(chosen ? .semibold : .regular))
                            .lineLimit(1)
                            .truncationMode(.tail)
                    }
                    .frame(maxWidth: .infinity, minHeight: 34)
                    .padding(.horizontal, 6)
                    .background(chosen ? Color(uiColor: .systemBackground) : .clear, in: RoundedRectangle(cornerRadius: 10))
                    .frame(minHeight: 44)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(tab.label)
                .accessibilityValue(state.description)
                .accessibilityAddTraits(chosen ? .isSelected : [])
                .accessibilityIdentifier(tab.slot == .first ? "server-first" : "server-second")
            }
            if tabs.count < 2 {
                Button { adding = true } label: {
                    Label("Add Server", systemImage: "plus").frame(width: 44, height: 44)
                }
                .accessibilityIdentifier("add-server")
            }
            Menu {
                Button("Reload", systemImage: "arrow.clockwise") { windows[current]?.reload() }
                Button("Remove Server", systemImage: "minus.circle", role: .destructive) { removing = current }
            } label: {
                Label("Server Options", systemImage: "ellipsis.circle").frame(width: 44, height: 44)
            }
            .accessibilityIdentifier("server-options")
        }
        .labelStyle(.iconOnly)
        .padding(.horizontal, 8)
        .background(Color(uiColor: .secondarySystemBackground).ignoresSafeArea(edges: .top))
    }

    /// Reconcile only the two addresses. The order of page callbacks and another iPad window's choices are irrelevant.
    private func reconcile(_ servers: ServerTabs) {
        let current = selection(in: servers)
        for (tab, window) in windows where !servers.tabs.contains(tab) {
            window.close()
            windows[tab] = nil
        }
        let open = openWindow
        for tab in servers.tabs where windows[tab] == nil {
            let kept = tab.restoring(place, saved: tab.slot == .first ? firstPlace : secondPlace)
            windows[tab] = ServerWindow(
                tab: tab, place: kept, selected: tab == current,
                openWindow: manyWindows ? { open(value: tab.server.at($0)) } : nil)
        }
        if let current { select(current, rememberChoice: false) }
        else { selected = ""; place = nil }
        if servers.tabs.count != 1 { adding = false }
    }

    private func select(_ tab: ServerTab, rememberChoice: Bool = true) {
        guard let window = windows[tab] else { return }
        for (other, page) in windows where other != tab { page.select(false) }
        selected = tab.address
        if rememberChoice { last = tab.address }
        window.select(true)
        if let value = window.place { remember(value, on: tab) }
    }

    private func remember(_ value: Place, on tab: ServerTab) {
        let kept = tab.server.at(value, window: place?.window ?? UUID())
        let url = tab.server.page(at: kept).absoluteString
        if tab.slot == .first { firstPlace = url } else { secondPlace = url }
        if selected == tab.address { place = kept }
    }

    private func connect(_ server: ServerAddress) {
        adding = false
        switch saved.opening(server) {
        case .select(let tab): select(tab)
        case .add(let tab):
            selected = tab.address
            last = tab.address
            if tab.slot == .first { address = tab.address } else { second = tab.address }
        case .full: break // Another window filled the second slot while this sheet was open.
        }
    }

    private func remove(_ tab: ServerTab) {
        guard saved.tabs.contains(tab) else { return }
        if tab.slot == .first { address = ""; firstPlace = "" }
        else { second = ""; secondPlace = "" }
        if last == tab.address { last = saved.tabs.first?.address ?? "" }
    }
}

/// The page reports the socket's state. A loaded page from an older server gets a neutral icon.
private struct ServerIndicator {
    let icon: String
    let color: Color
    let description: String

    @MainActor init(window: ServerWindow?) {
        if let problem = window?.problem {
            (icon, color, description) = ("exclamationmark.triangle.fill", .orange, problem.title)
            return
        }
        (icon, color, description) = switch window?.connection {
        case .connected: ("circle.fill", .green, "Connected")
        case .connecting: ("clock", .secondary, "Connecting")
        case .reconnecting: ("arrow.triangle.2.circlepath", .orange, "Reconnecting")
        case .unauthenticated: ("key.fill", .orange, "Sign in")
        case .versionMismatch: ("exclamationmark.triangle.fill", .orange, "Update required")
        case .closed: ("wifi.slash", .orange, "Disconnected")
        case nil: ("server.rack", .secondary, "Server")
        }
    }
}
