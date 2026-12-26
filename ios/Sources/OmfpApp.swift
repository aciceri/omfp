import OmfpAddress
import SwiftUI

/// omfp on an iPhone and an iPad: asks for the server's address, then shows that server. Who may enter is the server's to
/// say. An iPad opens as many windows as the person likes, and the system keeps the place of each.
@main
struct OmfpApp: App {
    /// Also edited in iOS Settings (Settings.bundle).
    @AppStorage("address") private var typed = ""

    var body: some Scene {
        WindowGroup(for: WindowPlace.self) { $place in
            if let server = try? ServerAddress(typed: typed) {
                ServerScreen(server: server, place: $place) { typed = "" }.id(server.origin)
            } else {
                AddressScreen { typed = $0.origin.absoluteString }
            }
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
                        Text("Your server asks you to sign in. You can change the address later in Settings.")
                    }
                }
                Button("Connect", action: connect).accessibilityIdentifier("connect")
            }
            .navigationTitle("OMFP")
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
    let server: ServerAddress
    @Binding var place: WindowPlace?
    let changeAddress: () -> Void
    /// Made when the screen appears: SwiftUI may build this struct many times, and each window opens the server.
    @State private var window: ServerWindow?
    @Environment(\.scenePhase) private var phase
    @Environment(\.supportsMultipleWindows) private var manyWindows
    @Environment(\.openWindow) private var openWindow

    var body: some View {
        ZStack {
            Color(uiColor: window?.background ?? .systemBackground).ignoresSafeArea()
            if let window {
                WebView(view: window.view)
                if let problem = window.problem {
                    ContentUnavailableView {
                        Label(problem.title, systemImage: problem.icon)
                    } description: {
                        Text(problem.detail)
                    } actions: {
                        Button(problem.action) { window.recover() }
                            .buttonStyle(.borderedProminent)
                            .accessibilityIdentifier("recover")
                        Button("Change address", action: changeAddress)
                    }
                    .background(.background)
                }
            }
        }
        .onAppear {
            guard window == nil else { return }
            window = ServerWindow(
                server: server, place: place,
                openWindow: manyWindows ? { openWindow(value: server.at($0)) } : nil,
                moved: { place = server.at($0, window: place?.window ?? UUID()) })
        }
        .navigationTitle(window?.title ?? "")
        .focusedSceneValue(\.serverWindow, window)
        .onChange(of: phase) { _, now in if now == .active { window?.shown() } }
    }
}

struct WebView: UIViewRepresentable {
    let view: UIView
    func makeUIView(context: Context) -> UIView { BelowWindowControls(view) }
    func updateUIView(_: UIView, context: Context) {}
}

/// Keeps `content` below the buttons that iPadOS 26 lays over the top corner of a window that does not fill the screen.
final class BelowWindowControls: UIView {
    init(_ content: UIView) {
        super.init(frame: .zero)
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

    @available(*, unavailable) required init?(coder _: NSCoder) { nil }
}
