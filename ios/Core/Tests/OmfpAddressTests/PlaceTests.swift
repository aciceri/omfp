import Foundation
import OmfpAddress
import Testing

private let server = try! ServerAddress(typed: "omfp.example")

@Test func aPlaceIsWhatOmfpPostsAndNothingElse() {
    #expect(Place(message: ["thread": "01K"]) == .thread("01K"))
    #expect(Place(message: ["workspace": "01W"]) == .workspace("01W"))
    let wrong: [Any] = [
        "01K", 1, [String: Any](), ["thread": ""], ["thread": 1], ["view": "x"], ["thread": "a", "workspace": "b"],
        ["thread": String(repeating: "x", count: 257)],
    ]
    for message in wrong { #expect(Place(message: message) == nil, "\(message)") }
}

@Test(arguments: [Place.thread("01K"), .workspace("a b&c=d#é/?%"), .thread("token=x")])
func aWindowOpensOnItsPlaceAndALinkToItNamesIt(place: Place) throws {
    let page = server.page(at: server.at(place))
    #expect(server.holds(page))
    #expect(server.place(opened: page) == place)
    // It cannot add a parameter of its own, such as a token.
    #expect(try #require(page.fragment(percentEncoded: true)).filter { $0 == "=" || $0 == "&" }.count == 1)
}

@Test func aPlaceOnAnotherServerOpensThePlainPage() throws {
    let other = try ServerAddress(typed: "other.example").at(.thread("01K"))
    #expect(server.page(at: other) == server.origin)
    #expect(server.page(at: nil) == server.origin)
}

@Test(arguments: [
    "https://omfp.example/", "https://omfp.example/#", "https://omfp.example/#view=x",
    "https://omfp.example/#thread=", "https://omfp.example/#thread=a&token=b", "https://omfp.example/app/a/b#thread=a",
    "https://omfp.example/?x=1#thread=a", "https://evil.example/#thread=a",
])
func otherLinksNameNoPlace(link: String) throws {
    #expect(server.place(opened: try #require(URL(string: link))) == nil)
}

@Test func twoWindowsAtOneChatAreTwo() {
    let first = server.at(.thread("01K"))
    #expect(server.at(.thread("01K")) != first)
    #expect(server.at(.thread("01K"), window: first.window) == first)
}

@Test func aKeptPlaceSurvivesTheSystem() throws {
    let kept = server.at(.workspace("a b"))
    #expect(try JSONDecoder().decode(WindowPlace.self, from: JSONEncoder().encode(kept)) == kept)
}
