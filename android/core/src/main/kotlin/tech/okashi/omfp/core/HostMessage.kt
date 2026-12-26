package tech.okashi.omfp.core

import kotlinx.serialization.json.JsonObject

/** The name a placeholder gives itself (`data-omfp-web-view`). */
@JvmInline
value class SlotId(val text: String)

/** The name under which a widget takes over a window that a page opened (UI-698). */
@JvmInline
value class PopupToken(val text: String)

/** Where a placeholder is in omfp's page, in CSS pixels from the page's top left corner. */
class Frame(val x: Double, val y: Double, val width: Double, val height: Double) {
    override fun equals(other: Any?): Boolean =
        other is Frame && other.x == x && other.y == y && other.width == width && other.height == height

    override fun hashCode(): Int = 31 * x.hashCode() + y.hashCode()

    override fun toString(): String = "$width×$height at $x,$y"
}

/** One placeholder of omfp's page, as the page describes it. */
data class Slot(
    val id: SlotId,
    /** `data-url`, as written; whether it may be opened is asked when it would be. */
    val url: String,
    val setup: GuestSetup,
    val popup: PopupToken?,
    val instanceKey: String?,
    val shortcuts: List<GuestShortcut>,
    val frame: Frame,
    val visible: Boolean,
    /** Something of omfp's page lies over it, such as a menu. */
    val covered: Boolean,
)

enum class GuestCommand(val key: String) { Reload("reload"), Back("back"), Forward("forward"), Focus("focus"), Blur("blur") }

enum class EditAction(val key: String) { Cut("cut"), Copy("copy"), Paste("paste"), SelectAll("selectAll") }

/**
 * What omfp's own page tells the app, read into what the app acts on. Only the top frame of the server's own origin is
 * heard, which the web view sees to; what such a page says is still read as a stranger's.
 */
sealed interface HostMessage {
    /** A page of omfp begins: said before anything else, so what follows belongs to the new page. */
    data object Started : HostMessage

    /** Where the window is now (UI-2112). */
    class Moved(val place: Place) : HostMessage

    /** The colour of the page, which continues behind the status bar and the gesture bar. */
    class Painted(val red: Int, val green: Int, val blue: Int) : HostMessage

    /** A link for the system's browser (`omfpOpenExternal`, UI-380). */
    class OpenExternal(val url: Url) : HostMessage

    /** What the page asks about its embedded pages, which the rules of those answer ([Guests]). */
    sealed interface ForGuests : HostMessage, GuestEvent

    /** Every placeholder the page has now. */
    data class Sync(val slots: List<Slot>, /** How many more the page has than a window draws. */ val dropped: Int) : ForGuests

    data class Command(val slot: SlotId, val command: GuestCommand) : ForGuests

    data class Post(val slot: SlotId, val json: String) : ForGuests

    data class Edit(val slot: SlotId, val action: EditAction) : ForGuests

    data class Find(val slot: SlotId, val key: Long, val text: String, val forward: Boolean, val next: Boolean) : ForGuests

    data class StopFind(val slot: SlotId) : ForGuests

    data class InsertCss(val slot: SlotId, val key: Long, val css: String) : ForGuests

    data class Close(val slot: SlotId) : ForGuests

    /** Why a message was not acted on. A newer page may say what this app does not know yet, which is no fault. */
    sealed interface Refusal {
        /** In plain words, without anything the page wrote: a message can hold what a person typed. */
        val explanation: String

        class TooLong(val length: Int) : Refusal {
            override val explanation get() =
                "omfp's page handed the app $length characters at once, more than the ${GuestLimits.MAX_BRIDGE_CHARS} " +
                    "it reads. Nothing of it was done."
        }

        data object NotAMessage : Refusal {
            override val explanation get() =
                "omfp's page handed the app something that is no JSON object with an action. Nothing was done."
        }

        class UnknownAction(action: String) : Refusal {
            /** Letters only and short: the name comes from the page. */
            val action: String = action.filter { it in 'a'..'z' || it in 'A'..'Z' }.take(32)
            override val explanation get() =
                "omfp's page asked for \"$action\", which this version of the app does not know. It was left undone; " +
                    "a newer server may need a newer app."
        }

        class Malformed(val action: String, val missing: String) : Refusal {
            override val explanation get() =
                "omfp's page asked for \"$action\" without a usable $missing. It was left undone."
        }
    }

    sealed interface Read {
        class Message(val message: HostMessage) : Read

        class Refused(val refusal: Refusal) : Read
    }

    companion object {
        fun read(text: String): Read {
            if (text.length > GuestLimits.MAX_BRIDGE_CHARS) return Read.Refused(Refusal.TooLong(text.length))
            val fields = Json.objectOrNull(text) ?: return Read.Refused(Refusal.NotAMessage)
            val action = Json.string(fields["action"]) ?: return Read.Refused(Refusal.NotAMessage)
            fun missing(what: String) = Read.Refused(Refusal.Malformed(action, what))
            fun slot(): SlotId? = name(fields["id"])?.let(::SlotId)
            fun key(): Long? = Json.integer(fields["key"])
            return when (action) {
                "start" -> Read.Message(Started)
                "place" -> fields["place"]?.let(Place::fromMessage)?.let { Read.Message(Moved(it)) } ?: missing("place")
                "paint" -> {
                    val rgb = Json.array(fields["rgb"])?.map { Json.integer(it)?.takeIf { part -> part in 0..255 }?.toInt() }
                    if (rgb == null || rgb.size != 3 || rgb.any { it == null }) {
                        missing("colour")
                    } else {
                        Read.Message(Painted(rgb[0]!!, rgb[1]!!, rgb[2]!!))
                    }
                }
                "openExternal" -> {
                    val url = Json.string(fields["url"])?.let(Url::parse)
                    if (url == null || url.scheme !in setOf("http", "https", "mailto")) missing("web or mail address")
                    else Read.Message(OpenExternal(url))
                }
                "sync" -> {
                    val all = Json.array(fields["slots"])?.mapNotNull { (it as? JsonObject)?.let(::slot) } ?: return missing("list of placeholders")
                    val distinct = all.distinctBy { it.id }
                    Read.Message(Sync(distinct.take(GuestLimits.MAX_SLOTS), (distinct.size - GuestLimits.MAX_SLOTS).coerceAtLeast(0)))
                }
                "command" -> {
                    val id = slot() ?: return missing("placeholder")
                    val command = Json.string(fields["name"])?.let { name -> GuestCommand.entries.firstOrNull { it.key == name } }
                        ?: return missing("command")
                    Read.Message(Command(id, command))
                }
                "post" -> {
                    val id = slot() ?: return missing("placeholder")
                    val json = Json.string(fields["json"])?.takeIf(::withinMessageLimit) ?: return missing("message")
                    Read.Message(Post(id, json))
                }
                "edit" -> {
                    val id = slot() ?: return missing("placeholder")
                    val edit = Json.string(fields["name"])?.let { name -> EditAction.entries.firstOrNull { it.key == name } }
                        ?: return missing("edit")
                    Read.Message(Edit(id, edit))
                }
                "find" -> {
                    val id = slot() ?: return missing("placeholder")
                    val text = Json.string(fields["text"])?.takeIf { it.isNotEmpty() && withinMessageLimit(it) } ?: return missing("text")
                    Read.Message(
                        Find(
                            id, key() ?: return missing("key"), text,
                            forward = Json.boolean(fields["forward"]) != false, next = Json.boolean(fields["next"]) == true,
                        ),
                    )
                }
                "stopFind" -> Read.Message(StopFind(slot() ?: return missing("placeholder")))
                "insertCSS" -> {
                    val id = slot() ?: return missing("placeholder")
                    val css = Json.string(fields["css"])?.takeIf(::withinMessageLimit) ?: return missing("style sheet")
                    Read.Message(InsertCss(id, key() ?: return missing("key"), css))
                }
                "close" -> Read.Message(Close(slot() ?: return missing("placeholder")))
                else -> Read.Refused(Refusal.UnknownAction(action))
            }
        }

        private fun name(value: kotlinx.serialization.json.JsonElement?): String? =
            Json.string(value)?.takeIf { it.isNotEmpty() && utf8Length(it) <= GuestLimits.MAX_NAME_BYTES }

        /** One placeholder; `null` for one without a name, which the page then draws itself. */
        private fun slot(fields: JsonObject): Slot? {
            val id = name(fields["id"]) ?: return null
            fun number(key: String): Double = Json.number(fields[key]) ?: 0.0
            return Slot(
                id = SlotId(id),
                url = Json.string(fields["url"]) ?: "about:blank",
                setup = GuestSetup.parse(Json.string(fields["setup"])),
                popup = name(fields["popup"])?.let(::PopupToken),
                instanceKey = instanceKey(Json.string(fields["instanceKey"])),
                shortcuts = GuestShortcut.parseList(Json.string(fields["shortcuts"])),
                frame = Frame(number("x"), number("y"), number("w").coerceAtLeast(0.0), number("h").coerceAtLeast(0.0)),
                visible = Json.boolean(fields["visible"]) == true,
                covered = Json.boolean(fields["covered"]) == true,
            )
        }
    }
}
