import OmfpAddress
import SwiftUI

/// Each window has its own server selection and places (UI-2112, UI-2118).
@main
struct OmfpApp: App {
    var body: some Scene {
        WindowGroup(for: WindowPlace.self) { $place in
            ServerSwitcher(place: $place)
        }
        .commands { PageCommands() }
    }
}

/// What the menu bar and the ⌘ key's list offer. A group of windows that open on a value gets no New Window by itself.
struct PageCommands: Commands {
    @FocusedValue(\.serverWindow) private var window

    var body: some Commands {
        CommandGroup(replacing: .newItem) {
            Button("New Window") { window?.openAnother?() }
                .keyboardShortcut("n")
                .disabled(window?.openAnother == nil)
        }
        CommandGroup(after: .toolbar) {
            Button("Switch server") { window?.requestServers() }
                .keyboardShortcut("s", modifiers: [.command, .shift])
                .disabled(window == nil)
            Button("Reload") { window?.reload() }
                .keyboardShortcut("r")
                .disabled(window == nil)
        }
    }
}

extension FocusedValues {
    @Entry var serverWindow: ServerWindow?
}

struct AddressScreen: View {
    var cancel: (() -> Void)?
    let choose: (ServerAddress) -> Void
    @State private var text = ""
    @State private var problem: String?
    @FocusState private var focused: Bool

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("omfp.example.com", text: $text)
                        .keyboardType(.URL)
                        .textContentType(.URL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .submitLabel(.go)
                        .focused($focused)
                        .onSubmit(connect)
                        .accessibilityIdentifier("address")
                } header: {
                    Text("Address of your omfp")
                } footer: {
                    if let problem {
                        Text(problem).foregroundStyle(.red).accessibilityIdentifier("problem")
                    } else {
                        Text(cancel == nil
                            ? "Your server will ask you to sign in. You can add a second server later."
                            : "Your other server stays open. Sign in to this one separately.")
                    }
                }
                Button("Connect", action: connect).accessibilityIdentifier("connect")
            }
            .navigationTitle(cancel == nil ? "OMFP" : "Add Server")
            .toolbar {
                if let cancel {
                    ToolbarItem(placement: .cancellationAction) { Button("Cancel", action: cancel) }
                }
            }
        }
        .onAppear { focused = true }
    }

    private func connect() {
        do throws(ServerAddress.Problem) {
            choose(try ServerAddress(typed: text))
        } catch {
            problem = switch error {
            case .empty: "Enter the address first."
            case .notAnAddress: "That is not a web address. It looks like omfp.example.com."
            case .notSecure: "This app only connects over https, so nobody on the way can read your chats."
            case .holdsCredentials: "Leave the name and password out of the address."
            }
        }
    }
}

struct ServerScreen: View {
    let window: ServerWindow
    let active: Bool
    let alternative: String
    let switchServer: () -> Void

    var body: some View {
        ZStack {
            WebView(view: window.view, interactive: active && window.problem == nil, servers: window.requestServers)
                .accessibilityAction(named: "Switch server", window.requestServers)
            if active, let problem = window.problem {
                ContentUnavailableView {
                    Label(problem.title, systemImage: problem.icon)
                } description: {
                    Text(problem.detail)
                } actions: {
                    Button(problem.action) { window.recover() }
                        .buttonStyle(.borderedProminent)
                        .accessibilityIdentifier("recover")
                    if let host = window.retryHost {
                        Button("Use browser sign-in for \(host)") { window.recover(usingBrowser: true) }
                            .accessibilityIdentifier("browser-sign-in")
                    }
                    Button(alternative, action: switchServer)
                        .accessibilityIdentifier("switch-server")
                    Button("Servers", action: window.requestServers)
                        .accessibilityIdentifier("servers")
                }
                .background(.background)
            } else if active, window.loading, window.connection == .connecting {
                VStack(spacing: 20) {
                    ProgressView("Connecting…")
                    Button(alternative, action: switchServer)
                        .accessibilityIdentifier("switch-server")
                }
                .padding(24)
                .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 16))
            }
        }
    }
}

struct WebView: UIViewRepresentable {
    let view: UIView
    let interactive: Bool
    let servers: () -> Void
    func makeUIView(context: Context) -> UIView { BelowWindowControls(view, servers: servers) }
    func updateUIView(_ container: UIView, context: Context) {
        view.isHidden = !interactive
        container.isUserInteractionEnabled = interactive
        container.accessibilityElementsHidden = !interactive
    }
}

/// Keeps `content` below the buttons that iPadOS 26 lays over the top corner of a window that does not fill the screen.
final class BelowWindowControls: UIView, UIGestureRecognizerDelegate {
    private let servers: () -> Void

    init(_ content: UIView, servers: @escaping () -> Void) {
        self.servers = servers
        super.init(frame: .zero)
        // UI-2119. Also works on older pages and when the page cannot respond to its own commands.
        let tap = UITapGestureRecognizer(target: self, action: #selector(switchServer))
        tap.numberOfTouchesRequired = 2
        tap.cancelsTouchesInView = false
        tap.delegate = self
        addGestureRecognizer(tap)
        content.translatesAutoresizingMaskIntoConstraints = false
        addSubview(content)
        let top = if #available(iOS 26, *) {
            layoutGuide(for: .safeArea(cornerAdaptation: .vertical)).topAnchor
        } else {
            topAnchor
        }
        NSLayoutConstraint.activate([
            content.topAnchor.constraint(equalTo: top),
            content.bottomAnchor.constraint(equalTo: bottomAnchor),
            content.leadingAnchor.constraint(equalTo: leadingAnchor),
            content.trailingAnchor.constraint(equalTo: trailingAnchor),
        ])
    }

    @objc private func switchServer() { servers() }

    func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer,
                           shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool { true }

    @available(*, unavailable) required init?(coder _: NSCoder) { nil }
}
