import GameController
import WebKit

/// A web view that has no field arrows to offer while a hardware keyboard is attached.
///
/// With such a keyboard an iPad floats a bar of them over every window that types, and the page loses that strip. It
/// shows no bar for an item without buttons. WebKit fills its item anew for each field, so emptying that one lasts for
/// one field only: here each asks and gets an empty one. The on-screen keyboard keeps its arrows.
class BarlessWebView: WKWebView {
    override var inputAssistantItem: UITextInputAssistantItem {
        guard GCKeyboard.coalesced != nil else { return super.inputAssistantItem }
        let none = UITextInputAssistantItem()
        (none.leadingBarButtonGroups, none.trailingBarButtonGroups) = ([], [])
        return none
    }
}
