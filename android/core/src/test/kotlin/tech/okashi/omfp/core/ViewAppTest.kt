package tech.okashi.omfp.core

import kotlinx.serialization.json.JsonObject
import java.io.StringWriter
import java.util.Properties
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlin.test.fail

internal fun viewApp(description: String): ViewApp = when (val read = ViewApp.read(description)) {
    is ViewApp.Read.App -> read.app
    is ViewApp.Read.Refused -> fail("refused: ${read.refusal.explanation}")
}

/**
 * A view's app opens the address that omfp's own page reads as that view (`ui/packages/app/src/vm/launch.ts`). The
 * cases of `view-app-addresses.json` are read by that page's tests too, so the app and the server agree on them.
 */
class ViewAppTest {
    private val shop = "workspace = shop\nview = review\ntitle = Review\n"

    private fun refusal(description: String): ViewApp.Refusal = when (val read = ViewApp.read(description)) {
        is ViewApp.Read.App -> fail("taken as the app of ${read.app.path}")
        is ViewApp.Read.Refused -> read.refusal
    }

    /** A description as a person would write it, whatever its values hold. */
    private fun description(fields: Map<String, String>): String =
        StringWriter().also { Properties().apply { putAll(fields) }.store(it, null) }.toString()

    private fun cases(): List<JsonObject> {
        val text = checkNotNull(javaClass.getResource("view-app-addresses.json")) { "the cases are not on the test's classpath" }
        return checkNotNull(Json.array(Json.parse(text.readText()))) { "the cases are no JSON array" }.map { it as JsonObject }
    }

    // spec: UI-1008, UI-1021, UI-1703
    @Test fun opensTheAddressOmfpReadsAsItsView() {
        val cases = cases()
        assertTrue(cases.size >= 7, "only ${cases.size} cases were read")
        for (case in cases) {
            val field = { key: String -> Json.string(case[key]) ?: fail("a case has no $key") }
            val app = viewApp(
                description(
                    mapOf("workspace" to field("workspace"), "view" to field("view"), "title" to field("title"), "mode" to field("mode")),
                ),
            )
            assertEquals(field("path"), app.path)
            assertEquals(field("title"), app.title)
        }
    }

    // spec: UI-1008
    @Test fun aViewAloneIsWhatADescriptionWithoutAModeAsksFor() {
        assertEquals("/app/shop/review?name=Review", viewApp(shop).path)
        assertEquals(viewApp(shop + "mode = plain\n").path, viewApp(shop).path)
        assertNull(viewApp(shop).server)
    }

    @Test fun readsWhatAPropertiesFileMaySay() {
        val written = "# The review app.\n! Another comment.\n\nworkspace:shop\nview review\n  title = Review \\u2713\n"
        assertEquals("/app/shop/review?name=Review%20%E2%9C%93", viewApp(written).path)
    }

    @Test fun theAddressIsAPageOfItsServerAndOfNoOther() {
        val server = server("omfp.example:8443")
        for (case in cases()) {
            val app = viewApp(
                description(listOf("workspace", "view", "title", "mode").associateWith { Json.string(case[it]) ?: fail("no $it") }),
            )
            val page = url(server.start(app))
            assertTrue(server.holds(page), page.text)
            assertEquals("https://omfp.example:8443" + app.path, page.text)
            // Its workspace and its view are one step of the path each, whatever they hold.
            assertEquals(3, page.path.split('/').drop(1).size, page.path)
            assertNull(page.fragment, page.text)
        }
        assertEquals(server.origin, server.start(null))
    }

    // spec: UI-1008
    @Test fun aWindowOfAViewsAppOpensOnTheViewUnlessItKeptAPlace() {
        val server = server("omfp.example")
        val app = viewApp(shop)
        val window = WindowId.of("00000000-0000-4000-8000-000000000001")!!
        val thread = Place.of(Place.Kind.Thread, "01K") ?: fail("no thread")
        assertEquals("https://omfp.example/app/shop/review?name=Review", server.page(null, app))
        assertEquals("https://omfp.example/#thread=01K", server.page(server.at(thread, window), app))
        // A place kept on another server means nothing on this one.
        assertEquals("https://omfp.example/app/shop/review?name=Review", server.page(server("other.example").at(thread, window), app))
        assertEquals(server.origin, server.page(null, null))
    }

    @Test fun aServerIsTakenAsItIsTypedInTheApp() {
        assertEquals("https://omfp.example", viewApp(shop + "server = omfp.example\n").server?.webOrigin)
        assertEquals("https://omfp.example:8443", viewApp(shop + "server = https://OMFP.example:8443/any/page#token=x\n").server?.webOrigin)
        assertEquals("http://localhost:7420", viewApp(shop + "server = http://localhost:7420\n").server?.webOrigin)
        for ((typed, problem) in listOf(
            "http://omfp.example" to ServerAddress.Problem.NotSecure,
            "https://me:secret@omfp.example" to ServerAddress.Problem.HoldsCredentials,
            "ftp://omfp.example" to ServerAddress.Problem.NotAnAddress,
            "omfp example" to ServerAddress.Problem.NotAnAddress,
        )) {
            val refused = assertIs<ViewApp.Refusal.NoServer>(refusal(shop + "server = $typed\n"), typed)
            assertEquals(problem, refused.problem, typed)
            // What may hold a password is not repeated.
            assertTrue("secret" !in refused.explanation, refused.explanation)
        }
    }

    @Test fun aColourIsSixHexDigits() {
        for (colour in listOf("#12141A", "#27695a", "#000000")) viewApp(shop + "colour = $colour\n")
        for (colour in listOf("27695a", "#276", "#27695a80", "#27695g", "green", "@color/x")) {
            val refused = assertIs<ViewApp.Refusal.Unusable>(refusal(shop + "colour = $colour\n"), colour)
            assertEquals("colour", refused.key)
        }
    }

    @Test fun saysWhichLineIsMissing() {
        for (key in listOf("workspace", "view", "title")) {
            val without = shop.lines().filterNot { it.startsWith(key) }.joinToString("\n")
            val refused = assertIs<ViewApp.Refusal.Missing>(refusal(without), key)
            assertEquals(key, refused.key)
            assertTrue("`$key`" in refused.explanation, refused.explanation)
        }
        assertEquals("workspace", assertIs<ViewApp.Refusal.Missing>(refusal("")).key)
        assertEquals("workspace", assertIs<ViewApp.Refusal.Missing>(refusal("# nothing yet\n")).key)
    }

    @Test fun refusesWhatNoAddressCanName() {
        val cases = listOf(
            "workspace = .\nview = review\ntitle = Review\n" to "workspace",
            "workspace = ..\nview = review\ntitle = Review\n" to "workspace",
            "workspace = shop\nview = .\ntitle = Review\n" to "view",
            "workspace = shop\nview = ..\ntitle = Review\n" to "view",
            "workspace =\nview = review\ntitle = Review\n" to "workspace",
            "workspace = shop\nview = review\ntitle =\n" to "title",
            // What nobody sees in an editor: a space at the end, a tab or a line break inside.
            "workspace = shop \nview = review\ntitle = Review\n" to "workspace",
            "workspace = shop\nview = re\\tview\ntitle = Review\n" to "view",
            "workspace = shop\nview = review\ntitle = Re\\nview\n" to "title",
            "workspace = shop\nview = review\ntitle = Review\\u0000\n" to "title",
            "workspace = ${"w".repeat(1025)}\nview = review\ntitle = Review\n" to "workspace",
            "workspace = shop\nview = ${"é".repeat(129)}\ntitle = Review\n" to "view",
            "workspace = shop\nview = review\ntitle = ${"t".repeat(81)}\n" to "title",
            shop + "mode = alone\n" to "mode",
            shop + "mode = Full\n" to "mode",
            shop + "mode =\n" to "mode",
            shop + "server =\n" to "server",
        )
        for ((description, key) in cases) {
            val refused = assertIs<ViewApp.Refusal.Unusable>(refusal(description), description)
            assertEquals(key, refused.key, description)
            assertTrue("`$key`" in refused.explanation, refused.explanation)
        }
        // The longest that are taken.
        viewApp("workspace = ${"w".repeat(1024)}\nview = ${"é".repeat(128)}\ntitle = ${"t".repeat(80)}\n")
    }

    @Test fun refusesALineItDoesNotKnowAndALineSaidTwice() {
        val unknown = assertIs<ViewApp.Refusal.Unknown>(refusal(shop + "color = #27695a\n"))
        assertEquals("color", unknown.key)
        assertTrue("`colour`" in unknown.explanation, unknown.explanation)
        // A name is repeated as far as it can be one, and no further.
        val long = assertIs<ViewApp.Refusal.Unknown>(refusal(shop + "${"k".repeat(200)}\\u0007 = 1\n"))
        assertEquals("k".repeat(40), long.key)
        val twice = assertIs<ViewApp.Refusal.Twice>(refusal(shop + "title = Other\n"))
        assertEquals("title", twice.key)
    }

    @Test fun refusesWhatIsNoDescription() {
        assertIs<ViewApp.Refusal.NotADescription>(refusal(shop + "title2 = \\u12zz\n"))
        val long = assertIs<ViewApp.Refusal.TooLong>(refusal(shop + "#" + "x".repeat(ViewApp.MAX_DESCRIPTION_CHARS)))
        assertTrue(long.length > ViewApp.MAX_DESCRIPTION_CHARS)
        // The longest that is read.
        viewApp(shop + "#" + "x".repeat(ViewApp.MAX_DESCRIPTION_CHARS - shop.length - 1))
    }

    @Test fun everyRefusalIsExplainedInWholeSentences() {
        val refusals = listOf(
            refusal(""), refusal(shop + "nope = 1\n"), refusal(shop + "title = b\n"), refusal(shop + "mode = x\n"),
            refusal(shop + "server = http://omfp.example\n"), refusal(shop + "x = \\u12zz\n"),
            refusal("#" + "x".repeat(ViewApp.MAX_DESCRIPTION_CHARS)),
        )
        // One of every kind of refusal there is.
        assertEquals(refusals.size, refusals.map { it::class }.toSet().size)
        for (refused in refusals) {
            assertTrue(refused.explanation.length > 60, refused.explanation)
            assertTrue(refused.explanation.endsWith("."), refused.explanation)
        }
    }
}
