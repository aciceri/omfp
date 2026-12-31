// UI-2118. Exercise real WebKit pages on two loopback ports. This test runs in a disposable simulator.
import Network
import XCTest

@MainActor
final class ServerTabsUITests: XCTestCase {
    // spec: UI-2119, UI-2118, UI-1850, UI-2112
    func testSwitchWhileOfflineAndAfterRelaunch() async throws {
        continueAfterFailure = false
        let cookie = "test-\(UUID().uuidString)"
        let mac = try await server("Mac", cookie: cookie)
        defer { mac.cancel() }
        let dune = try await server("Dune", cookie: cookie)
        defer { dune.cancel() }
        let macHost = "127.0.0.1:\(try XCTUnwrap(mac.port))"
        let duneHost = "127.0.0.1:\(try XCTUnwrap(dune.port))"
        // The test can remove saved addresses. Never use a developer's usual app data.
        let app = XCUIApplication(bundleIdentifier: "tech.okashi.omfp.switchtest")
        app.launchArguments = ["-address", "http://\(macHost)/"]
        app.launch()
        defer { app.terminate() }
        let first = app.buttons["server-first"]
        let other = app.buttons["server-second"]
        let page = app.webViews
        XCTAssertTrue(page.staticTexts["Mac ready"].waitForExistence(timeout: 10))
        XCTAssertFalse(first.exists)
        XCTAssertFalse(app.buttons["add-server"].exists)
        page.staticTexts["Mac ready"].tap(withNumberOfTaps: 1, numberOfTouches: 2)
        XCTAssertTrue(first.waitForExistence(timeout: 5))
        XCTAssertTrue(first.isSelected)
        if other.exists {
            other.tap()
            XCTAssertTrue(app.buttons["recover"].waitForExistence(timeout: 15))
            app.buttons["servers"].tap()
            removeCurrentServer(app)
            page.buttons["Mac servers"].tap()
        }
        first.tap()
        XCTAssertTrue(first.waitForNonExistence(timeout: 5))
        page.buttons["Edit Mac"].tap()
        XCTAssertTrue(page.staticTexts["Mac draft"].waitForExistence(timeout: 5))

        page.buttons["Mac servers"].tap()
        app.buttons["add-server"].tap()
        let field = app.textFields["address"]
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        field.tap()
        field.typeText("http://\(duneHost)/private?ignored=1")
        app.buttons["connect"].tap()
        XCTAssertTrue(page.staticTexts["Dune ready"].waitForExistence(timeout: 10))
        XCTAssertFalse(other.exists)
        page.buttons["Edit Dune"].tap()
        XCTAssertTrue(page.staticTexts["Dune draft"].waitForExistence(timeout: 5))
        page.buttons["Dune servers"].tap()
        XCTAssertTrue(other.waitForExistence(timeout: 5))
        XCTAssertTrue(other.isSelected)
        first.tap()
        XCTAssertTrue(page.staticTexts["Mac draft"].waitForExistence(timeout: 5))
        XCTAssertTrue(page.staticTexts["Mac resumed"].waitForExistence(timeout: 5))

        page.buttons["Mac servers"].tap()
        other.tap()
        XCTAssertTrue(page.staticTexts["Dune resumed"].waitForExistence(timeout: 5))
        XCTAssertTrue(page.staticTexts["Dune draft"].exists)
        app.terminate()
        dune.cancel()
        app.launch()
        XCTAssertTrue(app.buttons["recover"].waitForExistence(timeout: 15))
        app.buttons["switch-server"].tap()
        XCTAssertTrue(page.staticTexts["Mac signed in"].waitForExistence(timeout: 10))
        page.buttons["Mac servers"].tap()
        other.tap()
        XCTAssertTrue(app.buttons["recover"].waitForExistence(timeout: 15))
        app.buttons["servers"].tap()
        removeCurrentServer(app)
        XCTAssertTrue(page.staticTexts["Mac signed in"].waitForExistence(timeout: 5))
        XCTAssertFalse(other.exists)
    }

    private func removeCurrentServer(_ app: XCUIApplication) {
        app.buttons["Remove Server"].tap()
        app.buttons["Remove"].tap()
    }

    /// The two pages deliberately use the same cookie name on the same host. A shared store would overwrite it.
    private func server(_ name: String, cookie: String) async throws -> NWListener {
        let parameters = NWParameters.tcp
        parameters.requiredLocalEndpoint = .hostPort(host: .ipv4(.loopback), port: .any)
        let listener = try NWListener(using: parameters)
        let ready = expectation(description: "\(name) must listen on loopback before the app starts")
        listener.stateUpdateHandler = { state in
            if case .ready = state { ready.fulfill() }
        }
        let html = """
            <meta name="viewport" content="width=device-width">
            <h1 id="page"></h1><p id="wake"></p>
            <button onclick="page.textContent='\(name) draft'">Edit \(name)</button>
            <button onclick="webkit.messageHandlers.omfpServers.postMessage('show')">\(name) servers</button>
            <script>
            page.textContent = document.cookie.includes('\(cookie)=\(name)') ? '\(name) signed in' : '\(name) ready';
            document.cookie = '\(cookie)=\(name); max-age=600; path=/';
            window.addEventListener('omfp-shown', () => {
                if (document.cookie.includes('\(cookie)=\(name)')) wake.textContent = '\(name) resumed';
            });
            webkit.messageHandlers.omfpConnection.postMessage('connected');
            webkit.messageHandlers.omfpPlace.postMessage({thread:'\(name)'});
            </script>
            """
        let data = Data(("HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nCache-Control: no-store\r\n" +
            "Content-Length: \(html.utf8.count)\r\nConnection: close\r\n\r\n" + html).utf8)
        let queue = DispatchQueue(label: "omfp.fixture.\(name)")
        listener.newConnectionHandler = { client in
            client.start(queue: queue)
            client.receive(minimumIncompleteLength: 1, maximumLength: 8192) { _, _, _, _ in
                client.send(content: data, completion: .contentProcessed { _ in client.cancel() })
            }
        }
        listener.start(queue: queue)
        await fulfillment(of: [ready], timeout: 5)
        return listener
    }
}
