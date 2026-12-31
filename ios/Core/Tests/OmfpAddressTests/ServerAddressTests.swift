import Foundation
import OmfpAddress
import Testing

private func address(_ text: String) throws -> ServerAddress { try ServerAddress(typed: text) }
private func url(_ text: String) throws -> URL { try #require(URL(string: text)) }

@Test(arguments: [
    "omfp.example", " https://omfp.example ", "HTTPS://OMFP.example:443/a?b=c#token=secret", "omfp.example/",
])
func keepsOnlyTheOrigin(typed: String) throws {
    #expect(try address(typed).origin.absoluteString == "https://omfp.example/")
}

@Test func keepsAPortAndThisDevice() throws {
    #expect(try address("omfp.example:8443").origin.absoluteString == "https://omfp.example:8443/")
    #expect(try address("http://localhost:7420").origin.absoluteString == "http://localhost:7420/")
    #expect(try address("http://[::1]:7420").origin.absoluteString == "http://[::1]:7420/")
}

@Test(arguments: [
    ("", ServerAddress.Problem.empty), ("  ", .empty), ("http://omfp.example", .notSecure),
    ("ftp://omfp.example", .notAnAddress), ("https://", .notAnAddress), ("two words", .notAnAddress),
    ("https://me:pw@omfp.example", .holdsCredentials), ("javascript://x", .notAnAddress),
])
func saysWhatIsWrong(typed: String, problem: ServerAddress.Problem) {
    #expect(throws: problem) { try ServerAddress(typed: typed) }
}

@Test func onlyItsOwnPagesAreIts() throws {
    let server = try address("omfp.example")
    for own in ["https://omfp.example", "https://omfp.example/x?y#z", "https://omfp.example:443/"] {
        #expect(server.holds(try url(own)), "\(own)")
    }
    for other in [
        "http://omfp.example/", "https://omfp.example.evil/", "https://evil/omfp.example", "https://a.omfp.example/",
        "https://omfp.example:444/", "https://omfp.example@evil/", "omfp:///x", "about:blank",
    ] {
        #expect(!server.holds(try url(other)), "\(other)")
    }
}

@Test func theSignInReturnsToAPageOfThisServerOnly() throws {
    let server = try address("omfp.example")
    #expect(
        try server.page(returned: url("omfp:///.aaa/callback?code=a%2Fb&state=c"))?.absoluteString
            == "https://omfp.example/.aaa/callback?code=a%2Fb&state=c")
    for wrong in ["omfp://evil/x", "omfp:////evil/x", "https://omfp.example/x", "omfp:x", "omfp:///x#y"] {
        #expect(try server.page(returned: url(wrong)) == nil, "\(wrong)")
    }
}

@Test func aRedirectSignsInAndALinkLeaves() throws {
    let server = try address("omfp.example")
    let away = try url("https://login.example/authorize?x=1")
    #expect(try server.route(url("https://omfp.example/a"), mainFrame: true, loading: false, tapped: true) == .here)
    #expect(server.route(away, mainFrame: true, loading: true, tapped: true) == .signIn)
    #expect(server.route(away, mainFrame: true, loading: false, tapped: false) == .signIn)
    #expect(server.route(away, mainFrame: true, loading: false, tapped: true) == .browser)
    #expect(server.route(away, mainFrame: nil, loading: false, tapped: true) == .browser)
    #expect(server.route(away, mainFrame: false, loading: false, tapped: false) == .here)
    #expect(try server.route(url("http://login.example/"), mainFrame: true, loading: true, tapped: false) == .refuse)
    #expect(try server.route(url("javascript:alert(1)"), mainFrame: nil, loading: false, tapped: true) == .refuse)
}
