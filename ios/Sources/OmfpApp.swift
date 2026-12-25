import OmfpAddress
import SwiftUI

/// omfp on a phone: asks for the server's address, then shows that server. Who may enter is the server's to say.
@main
struct OmfpApp: App {
    /// Also edited in iOS Settings (Settings.bundle).
    @AppStorage("address") private var typed = ""

    var body: some Scene {
        WindowGroup {
            if let server = try? ServerAddress(typed: typed) {
                ServerScreen(server: server) { typed = "" }.id(server.origin)
            } else {
                AddressScreen { typed = $0.origin.absoluteString }
            }
        }
    }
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
    let changeAddress: () -> Void
    /// Made when the screen appears: SwiftUI may build this struct many times, and each window opens the server.
    @State private var window: ServerWindow?
    @Environment(\.scenePhase) private var phase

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
        .onAppear { if window == nil { window = ServerWindow(server: server) } }
        .onChange(of: phase) { _, now in if now == .active { window?.shown() } }
    }
}

struct WebView: UIViewRepresentable {
    let view: UIView
    func makeUIView(context: Context) -> UIView { view }
    func updateUIView(_: UIView, context: Context) {}
}
