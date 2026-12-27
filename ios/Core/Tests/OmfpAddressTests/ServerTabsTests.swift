// UI-2118. A saved address owns its storage and its place even when another server is in front.
import Foundation
import OmfpAddress
import Testing

private let mac = try! ServerAddress(typed: "mac.example")
private let dune = try! ServerAddress(typed: "dune.example:8443")
private let both = ServerTabs(address: mac.origin.absoluteString, second: dune.origin.absoluteString)

// spec: UI-2118, UI-002
@Test func addingTheSecondServerPreservesTheExistingWebKitProfile() throws {
    let single = ServerTabs(address: "MAC.example:443/a?secret=no#token=private", second: "")
    let original = try #require(single.tabs.first)
    #expect(original.slot == .first)
    #expect(original.server == mac)
    #expect(original.label == "mac.example")
    #expect(single.opening(try ServerAddress(typed: "https://Mac.example/")) == .select(original))
    guard case .add(let new) = single.opening(dune) else {
        Issue.record("The second server must open without replacing the first")
        return
    }
    #expect(new.slot == .second)
    #expect(new.label == "dune.example:8443")
    #expect(both.tabs == [original, new])
    #expect(both.opening(dune) == .select(new))
    #expect(both.opening(try ServerAddress(typed: "third.example")) == .full)
}

// spec: UI-2118
@Test func brokenSettingsAndRemovalNeverReassignTheSurvivingProfile() throws {
    let other = try #require(both.tabs.last)
    for invalid in ["", "http://elsewhere.example", "https://user:pass@host", "two words"] {
        let single = ServerTabs(address: invalid, second: dune.origin.absoluteString)
        #expect(single.tabs == [other])
        #expect(single.selected(scene: mac.origin.absoluteString, restored: nil, last: "") == other)
        #expect(single.opening(mac) == .add(try #require(both.tabs.first)))
        #expect(ServerTabs(address: invalid, second: invalid).tabs.isEmpty)
    }
    #expect(ServerTabs(address: "mac.example", second: "https://MAC.example:443/").tabs.count == 1)
}

// spec: UI-2118, UI-2111, UI-2112
@Test func sceneSelectionWinsAndAPlaceNeverLeavesItsServer() throws {
    let first = try #require(both.tabs.first)
    let second = try #require(both.tabs.last)
    let chat = mac.at(.thread("a/b&c"))
    let draft = dune.at(.workspace("projects"))
    #expect(both.selected(scene: "", restored: nil, last: second.address) == second)
    #expect(both.selected(scene: "", restored: chat, last: second.address) == first)
    #expect(both.selected(scene: second.address, restored: chat, last: first.address) == second)
    // On iPhone the scene snapshot can lag a tap just before termination.
    #expect(both.selected(scene: first.address, restored: chat, last: second.address, multipleWindows: false) == second)
    #expect(both.selected(scene: first.address, restored: chat, last: second.address, multipleWindows: true) == first)
    #expect(both.selected(scene: "https://unknown.example/", restored: nil, last: "") == first)
    #expect(first.restoring(chat, saved: "") == chat)
    let saved = dune.page(at: draft).absoluteString
    #expect(second.restoring(chat, saved: saved)?.place == draft.place)
    #expect(first.restoring(nil, saved: saved) == nil)
    #expect(second.restoring(chat, saved: "https://dune.example:8443/?token=x#thread=bad") == nil)
}

// spec: UI-2118
@Test func connectionMessagesAreOnlyKnownStates() {
    #expect(TabConnection(message: "connected") == .connected)
    #expect(TabConnection(message: "unauthenticated") == .unauthenticated)
    #expect(TabConnection(message: "version_mismatch") == .versionMismatch)
    #expect(TabConnection(message: ["kind": "connected"]) == nil)
    #expect(TabConnection(message: "ok") == nil)
    #expect(TabConnection(message: true) == nil)
}

// spec: UI-2118
@Test func historiesOfAddingClosingSwitchingAndRelaunchingKeepTheRightStorage() throws {
    // All four-step histories over two origins, including repeated opens, removal of an absent tab and full restarts.
    enum Step: CaseIterable { case openMac, openDune, closeFirst, closeSecond, relaunch }
    func check(_ history: [Step]) throws {
        var addresses = ["", ""]
        var active = ""
        var model: [ServerAddress?] = [nil, nil]
        var expected: ServerAddress?
        for step in history {
            let before = ServerTabs(address: addresses[0], second: addresses[1])
            switch step {
            case .openMac, .openDune:
                let wanted = step == .openMac ? mac : dune
                if !model.contains(wanted) { model[model[0] == nil ? 0 : 1] = wanted }
                expected = wanted
                switch before.opening(wanted) {
                case .select(let tab): active = tab.address
                case .add(let tab):
                    addresses[tab.slot == .first ? 0 : 1] = tab.address
                    active = tab.address
                case .full:
                    Issue.record("Unexpectedly full after \(history)")
                    return
                }
            case .closeFirst, .closeSecond:
                let slot = step == .closeFirst ? 0 : 1
                model[slot] = nil
                addresses[slot] = ""
                if !model.contains(expected) { expected = model[1 - slot] }
            case .relaunch: break
            }
            let after = ServerTabs(address: addresses[0], second: addresses[1])
            let shown = after.selected(scene: step == .relaunch ? "" : active, restored: nil, last: active)
            active = shown?.address ?? ""
            #expect(shown?.server == expected, "After \(history)")
            #expect(after.tabs.map(\.server) == model.compactMap { $0 }, "After \(history)")
            for tab in after.tabs {
                #expect(tab.server == model[tab.slot == .first ? 0 : 1], "After \(history)")
            }
        }
        if history.count < 4 {
            for step in Step.allCases { try check(history + [step]) }
        }
    }
    try check([])
}
