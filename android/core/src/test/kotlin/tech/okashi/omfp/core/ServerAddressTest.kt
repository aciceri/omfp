package tech.okashi.omfp.core

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlin.test.fail

internal fun server(typed: String): ServerAddress = when (val result = ServerAddress.typed(typed)) {
    is ServerAddress.Typed.Address -> result.server
    is ServerAddress.Typed.Refused -> fail("$typed was refused: ${result.problem}")
}

internal fun url(text: String): Url = Url.parse(text) ?: fail("$text does not split")

/** The same cases as the iOS app's (`ios/Core/Tests`), so the two apps open and refuse the same addresses. */
class ServerAddressTest {
    private fun problem(typed: String): ServerAddress.Problem = when (val result = ServerAddress.typed(typed)) {
        is ServerAddress.Typed.Address -> fail("$typed was taken as ${result.server}")
        is ServerAddress.Typed.Refused -> result.problem
    }

    @Test fun keepsOnlyTheOrigin() {
        for (typed in listOf(
            "omfp.example", " https://omfp.example ", "HTTPS://OMFP.example:443/a?b=c#token=secret", "omfp.example/",
        )) {
            assertEquals("https://omfp.example/", server(typed).origin, typed)
        }
    }

    @Test fun keepsAPortAndThisDevice() {
        assertEquals("https://omfp.example:8443/", server("omfp.example:8443").origin)
        assertEquals("http://localhost:7420/", server("http://localhost:7420").origin)
        assertEquals("http://[::1]:7420/", server("http://[::1]:7420").origin)
        assertEquals("https://xn--mnchen-3ya.example/", server("münchen.example").origin)
    }

    @Test fun saysWhatIsWrong() {
        val cases = listOf(
            "" to ServerAddress.Problem.Empty, "  " to ServerAddress.Problem.Empty,
            "http://omfp.example" to ServerAddress.Problem.NotSecure,
            "http://10.0.2.2:7420" to ServerAddress.Problem.NotSecure,
            "ftp://omfp.example" to ServerAddress.Problem.NotAnAddress,
            "https://" to ServerAddress.Problem.NotAnAddress, "two words" to ServerAddress.Problem.NotAnAddress,
            "https://me:pw@omfp.example" to ServerAddress.Problem.HoldsCredentials,
            "javascript://x" to ServerAddress.Problem.NotAnAddress,
            "https://omfp.example:0" to ServerAddress.Problem.NotAnAddress,
            "https://omfp.example:99999" to ServerAddress.Problem.NotAnAddress,
            "https://omfp.example:port" to ServerAddress.Problem.NotAnAddress,
            "https://omfp%2eexample" to ServerAddress.Problem.NotAnAddress,
        )
        for ((typed, expected) in cases) assertEquals(expected, problem(typed), typed)
    }

    @Test fun onlyItsOwnPagesAreIts() {
        val server = server("omfp.example")
        for (own in listOf("https://omfp.example", "https://omfp.example/x?y#z", "https://omfp.example:443/")) {
            assertTrue(server.holds(url(own)), own)
        }
        for (other in listOf(
            "http://omfp.example/", "https://omfp.example.evil/", "https://evil/omfp.example", "https://a.omfp.example/",
            "https://omfp.example:444/", "https://omfp.example@evil/", "omfp:///x", "about:blank",
            "https://omfp.example@omfp.example/", "//omfp.example/", "/x",
        )) {
            assertFalse(server.holds(url(other)), other)
        }
    }

    @Test fun theSignInReturnsToAPageOfThisServerOnly() {
        val server = server("omfp.example")
        assertEquals(
            "https://omfp.example/.aaa/callback?code=a%2Fb&state=c",
            server.page(returned = url("omfp:///.aaa/callback?code=a%2Fb&state=c"))?.text,
        )
        for (wrong in listOf(
            "omfp://evil/x", "omfp:////evil/x", "https://omfp.example/x", "omfp:x", "omfp:///x#y", "omfp:///\\evil/x",
            "omfp://@/x",
        )) {
            assertNull(server.page(returned = url(wrong)), wrong)
        }
    }

    @Test fun aRedirectSignsInAndALinkLeaves() {
        val server = server("omfp.example")
        val away = url("https://login.example/authorize?x=1")
        assertEquals(Route.Here, server.route(url("https://omfp.example/a"), mainFrame = true, loading = false, tapped = true))
        assertEquals(Route.SignIn, server.route(away, mainFrame = true, loading = true, tapped = true))
        assertEquals(Route.SignIn, server.route(away, mainFrame = true, loading = false, tapped = false))
        assertEquals(Route.Browser, server.route(away, mainFrame = true, loading = false, tapped = true))
        assertEquals(Route.Browser, server.route(away, mainFrame = null, loading = false, tapped = true))
        assertEquals(Route.Here, server.route(away, mainFrame = false, loading = false, tapped = false))
        assertEquals(Route.Here, server.route(url("about:blank"), mainFrame = true, loading = false, tapped = false))
        assertEquals(
            Route.Refuse, server.route(url("http://login.example/"), mainFrame = true, loading = true, tapped = false),
        )
        assertEquals(
            Route.Refuse, server.route(url("javascript:alert(1)"), mainFrame = null, loading = false, tapped = true),
        )
        assertEquals(
            Route.Refuse, server.route(url("intent://x#Intent;end"), mainFrame = true, loading = false, tapped = true),
        )
    }

    @Test fun anAddressSplitsWithoutBeingRead() {
        val split = url("HTTPS://Me@Example.COM:8443/a%20b?q=1#f")
        assertEquals(listOf("https", "Me", "example.com", "/a%20b", "q=1", "f"), with(split) { listOf(scheme, userInfo, host, path, query, fragment) })
        assertEquals(8443, split.port)
        assertEquals("HTTPS://Me@Example.COM:8443/a%20b?q=1", split.document)
        assertEquals("[::1]", url("http://[::1]:7420/").host)
        assertEquals("", url("omfp:///x").authority)
        assertNull(url("omfp:/x").authority)
        for (broken in listOf("https://a:b/", "https://[::1/", "https://[::1]x/", "https://a:123456/")) {
            assertNull(Url.parse(broken), broken)
        }
    }
}
