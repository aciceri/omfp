package tech.okashi.omfp.core

/**
 * The origin of one omfp server, as its owner typed it: HTTPS, or HTTP on this device alone. Only [typed] makes one,
 * so whoever holds one holds an address this app may open.
 */
class ServerAddress private constructor(
    val scheme: String,
    val host: String,
    /** The port when it is not the scheme's own. */
    val port: Int?,
) {
    /** `https://host/`: the page the app opens first. */
    val origin: String get() = "$webOrigin/"

    /** `https://host`: what a page of this server calls its origin. */
    val webOrigin: String get() = "$scheme://$host" + (port?.let { ":$it" } ?: "")

    internal val effectivePort: Int get() = port ?: defaultPort(scheme)

    override fun equals(other: Any?): Boolean =
        other is ServerAddress && other.scheme == scheme && other.host == host && other.port == port

    override fun hashCode(): Int = webOrigin.hashCode()

    override fun toString(): String = webOrigin

    /** Why what was typed is no address of a server. */
    enum class Problem { Empty, NotAnAddress, NotSecure, HoldsCredentials }

    /** What typing an address gives: the server, or why not. */
    sealed interface Typed {
        class Address(val server: ServerAddress) : Typed

        class Refused(val problem: Problem) : Typed
    }

    /** Whether [url] belongs to this server. Anything that is no web address of it does not. */
    fun holds(url: Url): Boolean = url.userInfo == null && reaches(url)

    /**
     * Whether opening [url] would reach this server, also when it carries a name and a password, which a web view
     * drops before it asks. What must stay away from this server is asked this.
     */
    internal fun reaches(url: Url): Boolean {
        val scheme = url.scheme ?: return false
        if (scheme != "http" && scheme != "https") return false
        return scheme == this.scheme && url.host == host && (url.port ?: defaultPort(scheme)) == effectivePort
    }

    /**
     * Where the sign-in window sends the person back to: `omfp:///path?query` names a page of this server and can name
     * nothing else. The page itself checks that this app began the sign-in.
     */
    fun page(returned: Url): Url? {
        if (returned.scheme != RETURN_SCHEME || !returned.authority.isNullOrEmpty()) return null
        val path = returned.path
        if (!path.startsWith("/") || path.startsWith("//") || path.contains('\\') || returned.fragment != null) return null
        val page = Url.parse(webOrigin + path + (returned.query?.let { "?$it" } ?: "")) ?: return null
        return page.takeIf(::holds)
    }

    /**
     * What to do with a page the web view wants to show.
     *
     * @param mainFrame whether the whole window would change; `false` for a frame in the page, `null` for a new window.
     * @param loading whether a page of this server was being opened, so that leaving it is a redirect.
     * @param tapped whether the person followed a link.
     */
    fun route(url: Url, mainFrame: Boolean?, loading: Boolean, tapped: Boolean): Route {
        val scheme = url.scheme ?: ""
        return when (mainFrame) {
            false -> Route.Here
            null -> if (scheme in LEAVING) Route.Browser else Route.Refuse
            true -> when {
                holds(url) || url.text == "about:blank" -> Route.Here
                scheme == "https" -> if (loading || !tapped) Route.SignIn else Route.Browser
                tapped && (scheme == "http" || scheme == "mailto") -> Route.Browser
                else -> Route.Refuse
            }
        }
    }

    companion object {
        /** The scheme of the address a sign-in ends on (README.md). */
        const val RETURN_SCHEME = "omfp"

        private val LEAVING = setOf("http", "https", "mailto")
        private val LOOPBACK = setOf("localhost", "127.0.0.1", "[::1]")
        private val NAME = Regex("""^[a-z0-9]([a-z0-9_-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9_-]*[a-z0-9])?)*\.?$""")
        private val IPV6 = Regex("""^\[[0-9a-f:.]+]$""")

        internal fun defaultPort(scheme: String): Int = if (scheme == "https") 443 else 80

        /**
         * Accepts `omfp.example` and `https://omfp.example/any/page#anything`; only the origin is kept, so a pasted
         * link never leaves a token in the settings.
         */
        fun typed(typed: String): Typed {
            val text = typed.trim()
            if (text.isEmpty()) return Typed.Refused(Problem.Empty)
            val url = Url.parse(if (text.contains("://")) text else "https://$text")
                ?: return Typed.Refused(Problem.NotAnAddress)
            val scheme = url.scheme ?: return Typed.Refused(Problem.NotAnAddress)
            val host = url.host?.let(::asciiHost) ?: return Typed.Refused(Problem.NotAnAddress)
            if (url.userInfo != null) return Typed.Refused(Problem.HoldsCredentials)
            if (scheme != "https" && scheme != "http") return Typed.Refused(Problem.NotAnAddress)
            if (scheme != "https" && host !in LOOPBACK) return Typed.Refused(Problem.NotSecure)
            return Typed.Address(ServerAddress(scheme, host, url.port?.takeIf { it != defaultPort(scheme) }))
        }

        /** The host as an address carries it: ASCII, a name or an IPv6 literal; `null` for anything else. */
        private fun asciiHost(host: String): String? {
            if (host.isEmpty() || host.contains('%')) return null
            if (IPV6.matches(host)) return host
            val ascii = try {
                java.net.IDN.toASCII(host).lowercase()
            } catch (_: IllegalArgumentException) {
                return null
            }
            return ascii.takeIf(NAME::matches)
        }
    }
}

/** What to do with a page the web view wants to show. */
enum class Route {
    Here,

    /** The server sent the person elsewhere, which is how it asks for a sign-in. */
    SignIn,

    /** A link the person followed out of omfp. */
    Browser,
    Refuse,
}
