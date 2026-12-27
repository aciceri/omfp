package tech.okashi.omfp.core

/**
 * A web address split into its parts as RFC 3986 splits it (appendix B). Nothing is decoded and nothing is fetched:
 * the parts are what the rules of this app compare. The scheme and the host are in lower case.
 *
 * Any text splits somehow; only an authority whose port is no number is no address at all.
 */
class Url private constructor(
    /** The address as it was given. */
    val text: String,
    val scheme: String?,
    /** What stands between `//` and the path; `null` without `//`, empty for `omfp:///x`. */
    val authority: String?,
    val userInfo: String?,
    /** In lower case, an IPv6 literal in its brackets; `null` without an authority, empty for an empty one. */
    val host: String?,
    val port: Int?,
    val path: String,
    val query: String?,
    val fragment: String?,
) {
    override fun equals(other: Any?): Boolean = other is Url && other.text == text

    override fun hashCode(): Int = text.hashCode()

    override fun toString(): String = text

    /** The address without its fragment: two addresses that agree on it name the same document. */
    val document: String get() = if (fragment == null) text else text.substring(0, text.length - fragment.length - 1)

    companion object {
        private val parts = Regex("""^(?:([^:/?#]+):)?(?://([^/?#]*))?([^?#]*)(?:\?([^#]*))?(?:#(.*))?$""", RegexOption.DOT_MATCHES_ALL)

        fun parse(text: String): Url? {
            val match = parts.matchEntire(text) ?: return null
            val (scheme, authority, path, query, fragment) = match.groups.drop(1).map { it?.value }
            var userInfo: String? = null
            var host: String? = null
            var port: Int? = null
            if (authority != null) {
                val at = authority.lastIndexOf('@')
                if (at >= 0) userInfo = authority.substring(0, at)
                val hostPort = authority.substring(at + 1)
                val colon = if (hostPort.startsWith("[")) {
                    val close = hostPort.indexOf(']')
                    if (close < 0) return null
                    if (close == hostPort.length - 1) -1 else if (hostPort[close + 1] == ':') close + 1 else return null
                } else {
                    hostPort.lastIndexOf(':')
                }
                if (colon >= 0) {
                    val digits = hostPort.substring(colon + 1)
                    if (digits.isNotEmpty()) {
                        if (digits.length > 5 || !digits.all { it in '0'..'9' }) return null
                        port = digits.toInt().takeIf { it in 1..65535 } ?: return null
                    }
                    host = hostPort.substring(0, colon).lowercase()
                } else {
                    host = hostPort.lowercase()
                }
            }
            return Url(text, scheme?.lowercase(), authority, userInfo, host, port, path ?: "", query, fragment)
        }
    }
}

/** Percent-encoding of text that goes into an address, and back. */
internal object Percent {
    private const val PLAIN = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.~"
    private const val HEX = "0123456789ABCDEF"

    /** Everything but letters, digits and `-_.~` is encoded, so the result adds no `=`, `&` or `#` of its own. */
    fun encode(text: String): String = buildString {
        for (byte in text.toByteArray(Charsets.UTF_8)) {
            val char = byte.toInt().toChar()
            if (byte >= 0 && char in PLAIN) {
                append(char)
            } else {
                append('%').append(HEX[(byte.toInt() shr 4) and 0xF]).append(HEX[byte.toInt() and 0xF])
            }
        }
    }

    /** The text `encoded` stands for; `null` where a `%` is not followed by two hex digits or the bytes are no UTF-8. */
    fun decode(encoded: String): String? {
        val bytes = java.io.ByteArrayOutputStream(encoded.length)
        var at = 0
        while (at < encoded.length) {
            val char = encoded[at]
            if (char == '%') {
                if (at + 2 >= encoded.length) return null
                val high = Character.digit(encoded[at + 1], 16)
                val low = Character.digit(encoded[at + 2], 16)
                if (high < 0 || low < 0) return null
                bytes.write((high shl 4) or low)
                at += 3
            } else {
                bytes.write(char.toString().toByteArray(Charsets.UTF_8))
                at += 1
            }
        }
        val decoder = Charsets.UTF_8.newDecoder()
            .onMalformedInput(java.nio.charset.CodingErrorAction.REPORT)
            .onUnmappableCharacter(java.nio.charset.CodingErrorAction.REPORT)
        return try {
            decoder.decode(java.nio.ByteBuffer.wrap(bytes.toByteArray())).toString()
        } catch (_: java.nio.charset.CharacterCodingException) {
            null
        }
    }
}
