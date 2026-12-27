package tech.okashi.omfp.core

import kotlinx.serialization.json.JsonObject

/**
 * The limits that omfp's page and its embedded pages are held to (UI-682, UI-687, UI-698, UI-1611, UI-1720). The
 * desktop window and the iOS app hold them to the same.
 */
object GuestLimits {
    /** The longest message between a widget and its page, as UTF-8 (UI-687). */
    const val MAX_MESSAGE_BYTES = 1 shl 20

    /** The longest `instanceKey` (UI-1720). */
    const val MAX_INSTANCE_KEY_BYTES = 16_384

    /** The longest list of shortcuts, as its JSON text (UI-1611). */
    const val MAX_SHORTCUTS_BYTES = 16_384

    /** How much a page that no widget shows may have said before the rest is dropped (UI-698, UI-1724). */
    const val MAX_HELD_BYTES = 4 * MAX_MESSAGE_BYTES

    /** How many messages a kept page may have said before the rest is dropped (UI-1724). */
    const val MAX_HELD_POSTS = 1_000

    /** How long a page waits for a widget to show it before it is closed (UI-698, UI-1724). */
    const val WAIT_SECONDS = 10L

    /**
     * How many embedded pages one window draws. Each is a web view of its own, with its own memory; a widget that asks
     * for more gets the first ones.
     */
    const val MAX_SLOTS = 32

    /** The longest name of a placeholder or of a new window. */
    const val MAX_NAME_BYTES = 256

    /**
     * The longest text omfp's page may hand the app at once: every placeholder with its scripts. A longer one is
     * refused unread.
     */
    const val MAX_BRIDGE_CHARS = 16 * MAX_MESSAGE_BYTES
}

/** How many bytes [text] takes as UTF-8, without making them. */
internal fun utf8Length(text: String): Int {
    var bytes = 0
    var at = 0
    while (at < text.length) {
        val char = text[at]
        when {
            char.code < 0x80 -> bytes += 1
            char.code < 0x800 -> bytes += 2
            Character.isHighSurrogate(char) && at + 1 < text.length && Character.isLowSurrogate(text[at + 1]) -> {
                bytes += 4
                at += 1
            }
            else -> bytes += 3
        }
        at += 1
    }
    return bytes
}

/** The names of this device itself, as `@omfp/kit` knows them (UI-671). */
fun isLoopbackHost(rawHost: String): Boolean {
    val host = rawHost.lowercase()
    if (host == "localhost" || host.endsWith(".localhost") || host == "::1" || host == "[::1]" || host == "0.0.0.0") {
        return true
    }
    val octets = host.split('.')
    if (octets.size != 4 || octets[0] != "127") return false
    return octets.drop(1).all { part ->
        part.isNotEmpty() && part.length <= 3 && part.all { it in '0'..'9' } && part.toInt() <= 255
    }
}

/**
 * Whether an embedded page may be at [url] (UI-671, UI-682, UI-684): `about:blank`, `blob:`, `data:`, or a web page
 * that is not this server's own, under any name of this device. omfp's own pages hold the person's token.
 */
fun ServerAddress.allowsGuest(url: Url): Boolean = when (url.scheme) {
    "about" -> url.text == "about:blank"
    "blob", "data" -> true
    "http", "https" -> {
        val guestHost = url.host
        when {
            guestHost.isNullOrEmpty() || reaches(url) -> false
            else -> {
                val guestPort = url.port ?: ServerAddress.defaultPort(url.scheme)
                !(guestPort == effectivePort && isLoopbackHost(guestHost) && isLoopbackHost(host))
            }
        }
    }
    else -> false
}

/** What a placeholder asks of its page (`data-setup`, UI-687, UI-696). */
class GuestSetup(scripts: List<String>, val channel: Boolean, val windows: Boolean) {
    /** Run in the page's top frame before the page's own scripts. */
    val scripts: List<String> = scripts.toList()

    override fun equals(other: Any?): Boolean =
        other is GuestSetup && other.scripts == scripts && other.channel == channel && other.windows == windows

    override fun hashCode(): Int = 31 * scripts.hashCode() + (if (channel) 2 else 0) + (if (windows) 1 else 0)

    override fun toString(): String = "${scripts.size} scripts" + (if (channel) ", channel" else "") + (if (windows) ", windows" else "")

    companion object {
        val EMPTY = GuestSetup(emptyList(), channel = false, windows = false)

        /** As the desktop window reads it: unknown fields and scripts that are no text are dropped. */
        fun parse(json: String?): GuestSetup {
            val fields = json?.let(Json::objectOrNull) ?: return EMPTY
            return GuestSetup(
                scripts = Json.array(fields["scripts"])?.mapNotNull(Json::string) ?: emptyList(),
                channel = Json.boolean(fields["channel"]) == true,
                windows = Json.boolean(fields["windows"]) == true,
            )
        }
    }
}

/** A key that an embedded page leaves to its widget (UI-1611). A modifier that is not named is not held. */
class GuestShortcut(
    val id: String,
    val key: String,
    val ctrl: Boolean = false,
    val alt: Boolean = false,
    val shift: Boolean = false,
    val meta: Boolean = false,
) {
    override fun equals(other: Any?): Boolean =
        other is GuestShortcut && other.id == id && other.key == key && other.ctrl == ctrl && other.alt == alt &&
            other.shift == shift && other.meta == meta

    override fun hashCode(): Int = 31 * id.hashCode() + key.hashCode()

    companion object {
        /** The shortcuts of `data-shortcuts`; an entry that is not one is dropped, a text that is too long is none. */
        fun parseList(json: String?): List<GuestShortcut> {
            if (json == null || utf8Length(json) > GuestLimits.MAX_SHORTCUTS_BYTES) return emptyList()
            val items = Json.array(Json.parse(json)) ?: return emptyList()
            return items.mapNotNull { item ->
                val fields = item as? JsonObject ?: return@mapNotNull null
                val id = Json.string(fields["id"])?.takeIf(String::isNotEmpty) ?: return@mapNotNull null
                val key = Json.string(fields["key"])?.takeIf(String::isNotEmpty) ?: return@mapNotNull null
                fun held(name: String): Boolean? = if (name in fields) Json.boolean(fields[name]) else false
                GuestShortcut(
                    id, key,
                    ctrl = held("ctrl") ?: return@mapNotNull null,
                    alt = held("alt") ?: return@mapNotNull null,
                    shift = held("shift") ?: return@mapNotNull null,
                    meta = held("meta") ?: return@mapNotNull null,
                )
            }
        }

        /** The first shortcut that is this key, whatever its case, with exactly these modifiers. */
        fun match(shortcuts: List<GuestShortcut>, key: String, ctrl: Boolean, alt: Boolean, shift: Boolean, meta: Boolean): String? {
            val folded = key.lowercase()
            return shortcuts.firstOrNull {
                it.key.lowercase() == folded && it.ctrl == ctrl && it.alt == alt && it.shift == shift && it.meta == meta
            }?.id
        }
    }
}

/** A placeholder's `data-instance-key` (UI-1720): `null` for none, an empty one or one that is too long. */
fun instanceKey(raw: String?): String? =
    raw?.takeIf { it.isNotEmpty() && utf8Length(it) <= GuestLimits.MAX_INSTANCE_KEY_BYTES }

/** Whether a message between a widget and its page is short enough (UI-687). */
fun withinMessageLimit(json: String): Boolean = utf8Length(json) <= GuestLimits.MAX_MESSAGE_BYTES

/**
 * What a page said while no widget showed it (UI-698, UI-1724), in the order it said it. Holding more gives a new
 * value; this one stays as it is.
 */
class HeldMessages private constructor(val messages: List<String>, val bytes: Int) {
    /** These and [json]; `null` when that is one too many, in which case [json] is dropped. */
    fun hold(json: String, boundedCount: Boolean): HeldMessages? {
        val size = utf8Length(json)
        if (size > GuestLimits.MAX_MESSAGE_BYTES || bytes + size > GuestLimits.MAX_HELD_BYTES) return null
        if (boundedCount && messages.size >= GuestLimits.MAX_HELD_POSTS) return null
        return HeldMessages(messages + json, bytes + size)
    }

    override fun equals(other: Any?): Boolean = other is HeldMessages && other.messages == messages

    override fun hashCode(): Int = messages.hashCode()

    companion object {
        val NONE = HeldMessages(emptyList(), 0)
    }
}
