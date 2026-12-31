// UI-2120. Test the order of browser choices, switches and late system replies.
import Foundation
import OmfpAddress
import Testing

// spec: UI-2120, UI-2118
@Test func browserConsentIsForOneAttemptAndOneSite() throws {
    let site = try ServerAddress(typed: "https://login.example/authorize?state=first")
    let next = try ServerAddress(typed: "https://login.example/authorize?state=fresh")
    let different = try ServerAddress(typed: "https://login.example:9443")
    var flow = SignInFlow()
    flow.retryInBrowser()
    let firstAttempt = flow.begin(at: site)
    let first = try #require(firstAttempt)
    #expect(first.isPrivate)
    #expect(flow.begin(at: site) == nil)
    #expect(flow.finish(first, succeeded: false) == true)
    #expect(flow.retrySite == site)
    flow.retryInBrowser()
    let retryAttempt = flow.begin(at: next)
    let retry = try #require(retryAttempt)
    #expect(!retry.isPrivate)
    #expect(flow.finish(first, succeeded: true) == false)
    #expect(flow.finish(retry, succeeded: true) == true)
    #expect(flow.retrySite == nil)
    #expect(flow.finish(retry, succeeded: false) == false)
    let anotherAttempt = flow.begin(at: site)
    let another = try #require(anotherAttempt)
    #expect(another.isPrivate)
    #expect(flow.finish(another, succeeded: false) == true)
    flow.retryInBrowser()
    let redirectedAttempt = flow.begin(at: different)
    let redirected = try #require(redirectedAttempt)
    #expect(redirected.isPrivate)
    #expect(flow.finish(redirected, succeeded: true) == true)
    #expect(flow.begin(at: site)?.isPrivate == true)
}

// spec: UI-2120, UI-2118
@Test func switchingCancelsTheOutstandingReplyAndAnyBrowserChoice() throws {
    let site = try ServerAddress(typed: "login.example")
    var flow = SignInFlow()
    let oldAttempt = flow.begin(at: site)
    let old = try #require(oldAttempt)
    flow.reset()
    let activeAttempt = flow.begin(at: site)
    let active = try #require(activeAttempt)
    #expect(flow.finish(old, succeeded: true) == false)
    #expect(flow.finish(active, succeeded: false) == true)
    flow.retryInBrowser()
    flow.reset()
    #expect(flow.begin(at: site)?.isPrivate == true)
}
