package tech.okashi.omfp.core

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlin.test.fail

/** The iOS app's cases (`ios/Core/Tests`) and what Android adds to them. */
class GuestPolicyTest {
    // spec: UI-671, UI-682, UI-684
    @Test fun guestUrlsAllowWebPagesOffTheDaemonOnly() {
        val remote = server("https://omfp.example.com")
        for (allowed in listOf(
            "https://github.com/login", "http://example.com/docs", "https://omfp.example.com.evil.test/",
            "https://omfp.example.com:8443/", "http://localhost:5173/", "about:blank", "blob:https://github.com/1234",
            "data:text/html,<h1>hi</h1>",
        )) {
            assertTrue(remote.allowsGuest(url(allowed)), "expected allowed: $allowed")
        }
        for (refused in listOf(
            "https://omfp.example.com/", "https://omfp.example.com/app/ws/view", "https://OMFP.EXAMPLE.COM:443/x",
            "file:///etc/passwd", "javascript:alert(1)", "omfp:///callback", "ftp://example.com/file", "about:srcdoc",
            "intent://x#Intent;end", "content://media/1", "https:///x",
            // A web view drops the name before it asks, so this is the server's own page too.
            "https://someone@omfp.example.com/", "https://a:b@omfp.example.com/app",
        )) {
            assertFalse(remote.allowsGuest(url(refused)), "expected refused: $refused")
        }
    }

    // spec: UI-671
    @Test fun guestUrlsBlockLoopbackAliasesOfLocalDaemonPort() {
        val local = server("http://localhost:7420")
        for (alias in listOf(
            "http://localhost:7420/", "http://127.0.0.1:7420/", "http://127.0.0.2:7420/api", "http://sub.localhost:7420/",
            "http://[::1]:7420/", "http://0.0.0.0:7420/", "https://127.0.0.1:7420/", "http://x@127.0.0.1:7420/",
        )) {
            assertFalse(local.allowsGuest(url(alias)), "expected loopback alias refused: $alias")
        }
        assertTrue(local.allowsGuest(url("http://localhost:5173/")))
        assertTrue(local.allowsGuest(url("http://127.0.0.1:8080/")))
        assertFalse(isLoopbackHost("127.0.0.256"))
        assertFalse(isLoopbackHost("127.1"))
    }

    // spec: UI-687, UI-696
    @Test fun setupParsingKeepsValidFieldsAndDropsMalformedEntries() {
        assertEquals(GuestSetup.EMPTY, GuestSetup.parse(null))
        assertEquals(GuestSetup.EMPTY, GuestSetup.parse("not json"))
        assertEquals(
            GuestSetup(listOf("a()", "b()"), channel = true, windows = false),
            GuestSetup.parse("""{"scripts":["a()", 42, "b()"],"channel":true,"windows":false,"extra":"ignored"}"""),
        )
        assertEquals(GuestSetup.EMPTY, GuestSetup.parse("""{"scripts":"nope","channel":"true","windows":1}"""))
    }

    // spec: UI-1611
    @Test fun shortcutParsingAndExactMatching() {
        val list = GuestShortcut.parseList(
            """[{"id":"addr","key":"L","meta":true},{"id":"find","key":"f","ctrl":true,"shift":true},""" +
                """{"id":"","key":"x"},{"id":"bad","key":"x","alt":"yes"}]""",
        )
        assertEquals(2, list.size)
        fun match(key: String, ctrl: Boolean = false, shift: Boolean = false, meta: Boolean = false) =
            GuestShortcut.match(list, key, ctrl = ctrl, alt = false, shift = shift, meta = meta)
        assertEquals("addr", match("l", meta = true))
        assertEquals("addr", match("L", meta = true))
        assertNull(match("l", shift = true, meta = true))
        assertEquals("find", match("F", ctrl = true, shift = true))
        assertNull(match("f", ctrl = true))
        assertTrue(GuestShortcut.parseList("a".repeat(GuestLimits.MAX_SHORTCUTS_BYTES + 1)).isEmpty())
    }

    // spec: UI-1720
    @Test fun instanceKeyValidationEnforcesNonEmptyAndSizeLimit() {
        assertNull(instanceKey(null))
        assertNull(instanceKey(""))
        assertEquals("web:tab-1", instanceKey("web:tab-1"))
        val longest = "k".repeat(GuestLimits.MAX_INSTANCE_KEY_BYTES)
        assertEquals(longest, instanceKey(longest))
        assertNull(instanceKey(longest + "x"))
        // The limit is in bytes: this is half as many letters.
        assertNull(instanceKey("é".repeat(GuestLimits.MAX_INSTANCE_KEY_BYTES / 2 + 1)))
    }

    // spec: UI-687, UI-698, UI-1724
    @Test fun heldMessagesEnforcePerMessageTotalBytesAndCountLimits() {
        assertFalse(withinMessageLimit("x".repeat(GuestLimits.MAX_MESSAGE_BYTES + 1)))
        assertNull(HeldMessages.NONE.hold("x".repeat(GuestLimits.MAX_MESSAGE_BYTES + 1), boundedCount = true))
        var held = HeldMessages.NONE
        repeat(GuestLimits.MAX_HELD_POSTS) { held = assertNotNull(held.hold("""{"i":$it}""", boundedCount = true)) }
        assertNull(held.hold("""{"i":1000}""", boundedCount = true))
        // A window waiting to be taken over is held to the bytes alone.
        held = assertNotNull(held.hold("""{"extra":true}""", boundedCount = false))
        assertEquals(GuestLimits.MAX_HELD_POSTS + 1, held.messages.size)
        assertEquals("""{"i":0}""", held.messages.first())

        var heavy = HeldMessages.NONE
        repeat(8) { heavy = assertNotNull(heavy.hold("a".repeat(512 * 1024), boundedCount = false)) }
        assertNull(heavy.hold("x", boundedCount = false))
        assertEquals(8, heavy.messages.size)
    }

    @Test fun bytesAreCountedAsUtf8() {
        for (text in listOf("", "abc", "é", "€", "😀", "a😀é")) {
            assertEquals(text.toByteArray(Charsets.UTF_8).size, utf8Length(text), text)
        }
        // Half a pair, which JavaScript can hand over, counts as the three bytes it would take.
        assertEquals(3, utf8Length("\uD83D"))
        assertEquals(4, utf8Length("x\uDE00"))
    }

    private fun message(text: String): HostMessage = when (val read = HostMessage.read(text)) {
        is HostMessage.Read.Message -> read.message
        is HostMessage.Read.Refused -> fail("refused: ${read.refusal.explanation}")
    }

    private fun refusal(text: String): HostMessage.Refusal = when (val read = HostMessage.read(text)) {
        is HostMessage.Read.Message -> fail("taken: $text")
        is HostMessage.Read.Refused -> read.refusal
    }

    // spec: UI-682, UI-2112
    @Test fun whatThePageSaysIsReadIntoWhatTheAppActsOn() {
        assertEquals("thread 01K", assertIs<HostMessage.Moved>(message("""{"action":"place","place":{"thread":"01K"}}""")).place.toString())
        val painted = assertIs<HostMessage.Painted>(message("""{"action":"paint","rgb":[1,2,255]}"""))
        assertEquals(listOf(1, 2, 255), listOf(painted.red, painted.green, painted.blue))
        assertEquals("mailto", assertIs<HostMessage.OpenExternal>(message("""{"action":"openExternal","url":"mailto:a@b.c"}""")).url.scheme)
        assertEquals(GuestCommand.Back, assertIs<HostMessage.Command>(message("""{"action":"command","id":"a","name":"back"}""")).command)
        assertEquals(EditAction.SelectAll, assertIs<HostMessage.Edit>(message("""{"action":"edit","id":"a","name":"selectAll"}""")).action)
        val find = assertIs<HostMessage.Find>(message("""{"action":"find","id":"a","key":7,"text":"x","matchCase":true}"""))
        assertEquals(listOf(7L, true, false), listOf(find.key, find.forward, find.next))
        assertIs<HostMessage.StopFind>(message("""{"action":"stopFind","id":"a"}"""))
        assertEquals("b{}", assertIs<HostMessage.InsertCss>(message("""{"action":"insertCSS","id":"a","key":1,"css":"b{}"}""")).css)
        assertEquals("a", assertIs<HostMessage.Close>(message("""{"action":"close","id":"a"}""")).slot.text)
        assertEquals("{}", assertIs<HostMessage.Post>(message("""{"action":"post","id":"a","json":"{}"}""")).json)
    }

    // spec: UI-682
    @Test fun aPlaceholderIsReadFieldByField() {
        val sync = assertIs<HostMessage.Sync>(
            message(
                """{"action":"sync","slots":[{"id":"a","url":"https://x.example/","setup":"{\"channel\":true}",""" +
                    """"popup":null,"instanceKey":"k","shortcuts":"[{\"id\":\"s\",\"key\":\"l\"}]",""" +
                    """"x":1.5,"y":2,"w":-3,"h":4,"visible":true,"covered":false,"later":1},""" +
                    """{"id":"a","url":"https://twice.example/"},{"url":"https://nameless.example/"},7,{"id":"b"}]}""",
            ),
        )
        assertEquals(listOf("a", "b"), sync.slots.map { it.id.text })
        val first = sync.slots[0]
        assertEquals("https://x.example/", first.url)
        assertTrue(first.setup.channel)
        assertEquals("k", first.instanceKey)
        assertEquals(1, first.shortcuts.size)
        assertEquals(Frame(1.5, 2.0, 0.0, 4.0), first.frame)
        assertTrue(first.visible)
        val bare = sync.slots[1]
        assertEquals("about:blank", bare.url)
        assertEquals(GuestSetup.EMPTY, bare.setup)
        assertFalse(bare.visible)

        val many = (1..GuestLimits.MAX_SLOTS + 3).joinToString(",") { """{"id":"s$it"}""" }
        val capped = assertIs<HostMessage.Sync>(message("""{"action":"sync","slots":[$many]}"""))
        assertEquals(GuestLimits.MAX_SLOTS, capped.slots.size)
        assertEquals(3, capped.dropped)
    }

    @Test fun whatIsNoMessageIsRefusedAndSaysWhy() {
        assertIs<HostMessage.Refusal.NotAMessage>(refusal("nonsense"))
        assertIs<HostMessage.Refusal.NotAMessage>(refusal("[]"))
        assertIs<HostMessage.Refusal.NotAMessage>(refusal("""{"action":7}"""))
        assertIs<HostMessage.Refusal.TooLong>(refusal(" ".repeat(GuestLimits.MAX_BRIDGE_CHARS + 1)))
        val unknown = assertIs<HostMessage.Refusal.UnknownAction>(refusal("""{"action":"teleport<script>","id":"a"}"""))
        assertEquals("teleportscript", unknown.action)
        assertTrue(unknown.explanation.contains("newer app"))
        for (wrong in listOf(
            """{"action":"place","place":{"view":"x"}}""", """{"action":"paint","rgb":[1,2,256]}""",
            """{"action":"paint","rgb":[1,2]}""", """{"action":"openExternal","url":"intent://x"}""",
            """{"action":"sync"}""", """{"action":"command","id":"a","name":"explode"}""",
            """{"action":"command","name":"back"}""", """{"action":"edit","id":"a","name":"undo"}""",
            """{"action":"find","id":"a","key":1,"text":""}""", """{"action":"find","id":"a","key":1.5,"text":"x"}""",
            """{"action":"insertCSS","id":"a","css":"b{}"}""", """{"action":"close","id":""}""",
            """{"action":"post","id":"a","json":7}""",
        )) {
            val malformed = assertIs<HostMessage.Refusal.Malformed>(refusal(wrong), wrong)
            assertTrue(malformed.explanation.contains(malformed.action), wrong)
        }
    }

    // spec: UI-685, UI-687
    @Test fun whatGoesIntoAScriptIsQuoted() {
        val nasty = "a\"b\\c\nd</script>\u2028"
        val slot = SlotId(nasty)
        assertEquals(
            "window.__omfpWebViews?.navigated(${Json.quote(nasty)}, \"https://x.example/?q=\\\"\", true, false)",
            Scripts.report(HostReport.Navigated(slot, Location("https://x.example/?q=\"", canGoBack = true, canGoForward = false))),
        )
        assertFalse(Json.quote(nasty).contains("\n"))
        assertEquals("window.__omfpWebViews?.opened(\"a\", \"about:blank\", true, \"window-2\")", Scripts.report(HostReport.Opened(SlotId("a"), "about:blank", PopupToken("window-2"))))
        assertEquals("window.__omfpWebViews?.opened(\"a\", \"https://x.example/\", true, undefined)", Scripts.report(HostReport.Opened(SlotId("a"), "https://x.example/", null)))
        assertEquals("window.__omfpWebViews?.answered(\"a\", 3, {\"matches\":2,\"active\":1})", Scripts.report(HostReport.Answered(SlotId("a"), 3, """{"matches":2,"active":1}""")))
        assertTrue(Scripts.insertCss("a{content:\"`\${x}\"}").contains("""const css = "a{content:\"`${'$'}{x}\"}";"""))
        assertEquals("if (window.top === window) {\nlet a = 1 // note\n}", Scripts.topFrameOnly("let a = 1 // note"))
    }

    // spec: UI-682, UI-2110
    @Test fun thePagesScriptCarriesTheFactsOfItsWindow() {
        val script = Scripts.host(server("https://omfp.example.com:8443"), AppWord(keyboard = true, windows = false))
        assertFalse(script.contains("__OMFP__"))
        assertTrue(script.trimEnd().endsWith("""})({"origin":"https://omfp.example.com:8443","native":"__omfpAndroid","keyboard":true,"windows":false,"maxMessage":1048576,"recorded":50});"""))
        assertTrue(script.contains("window.__omfpWebViews = {"))
        assertEquals(
            "window.omfpIos = { keyboard: false, windows: true };window.dispatchEvent(new Event(\"omfp-ios-changed\"));",
            Scripts.tell(AppWord(keyboard = false, windows = true)),
        )
        assertTrue(Scripts.guestChannel.contains("""window["__omfpGuest"]"""))
    }
}
