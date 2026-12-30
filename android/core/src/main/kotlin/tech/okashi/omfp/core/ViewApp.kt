package tech.okashi.omfp.core

import java.io.StringReader
import java.util.Properties

/**
 * One view of a workspace as an app of its own (UI-1008): what a `<name>.properties` file describes for the build
 * (README.md, "A view as an app") and what the built app reads again from its own files. Only [read] makes one, so
 * whoever holds one holds an app whose address omfp reads as that view.
 */
class ViewApp private constructor(
    val workspace: String,
    val view: String,
    /** The app's name under its icon, and the name omfp gives the view's window. */
    val title: String,
    val mode: Mode,
    /** The server the app opens without asking; `null` when the person types the address, as in omfp itself. */
    val server: ServerAddress?,
) {
    /** What the window shows around the view. */
    enum class Mode(val key: String, internal val query: String) {
        /** The view alone, on a new chat of its workspace (UI-1008, UI-1009). */
        Plain("plain", ""),

        /** All of omfp around the view (UI-1021). */
        Full("full", "&full=1"),

        /** The view without any chat (UI-1703). */
        Standalone("standalone", "&standalone=1"),
    }

    /**
     * `/app/<workspace>/<view>?name=<title>`: the view's app on its server. The workspace and the view are one step of
     * the path each, whatever they hold.
     */
    val path: String
        get() = "/app/${Percent.encode(workspace)}/${Percent.encode(view)}?name=${Percent.encode(title)}${mode.query}"

    override fun toString(): String = path

    /** Why a description names no app, in words for whoever wrote it. */
    sealed interface Refusal {
        val explanation: String

        class TooLong(val length: Int) : Refusal {
            override val explanation get() =
                "The description is $length characters long, more than the $MAX_DESCRIPTION_CHARS that are read. It " +
                    "holds a handful of short lines: a workspace, a view and a title."
        }

        data object NotADescription : Refusal {
            override val explanation get() =
                "The description is no properties file: a `\\u` in it is not followed by four hex digits. Write the " +
                    "character itself, as the file is read as UTF-8, and a backslash as `\\\\`."
        }

        class Twice(key: String) : Refusal {
            val key: String = shown(key)
            override val explanation get() =
                "The description has the line `$key` twice. Android would get whichever came last, without a word " +
                    "about the other: remove one of the two."
        }

        class Unknown(key: String) : Refusal {
            val key: String = shown(key)
            override val explanation get() =
                "The description has a line `$key`, which says nothing about an app. The lines it may have are " +
                    KEYS.dropLast(1).joinToString(", ") { "`$it`" } + " and `${KEYS.last()}`."
        }

        class Missing(val key: String) : Refusal {
            override val explanation get() = "The description has no line `$key`. ${NEEDS.getValue(key)}"
        }

        class Unusable(val key: String, val why: Why) : Refusal {
            enum class Why { Empty, Unseen, Steps, TooLong, NoMode, NoColour }

            override val explanation get() = "The line `$key` of the description " + when (why) {
                Why.Empty -> "says nothing. ${NEEDS[key] ?: "Leave the whole line out, or say what it is for."}"
                Why.Unseen ->
                    "ends in a space or holds a tab, a line break or another character that nobody sees. It would " +
                        "become part of what the app asks its server for, where nobody would look for it: remove it."
                Why.Steps -> "is `.` or `..`, which an address reads as a step between folders. It can name no $key."
                Why.TooLong -> "is longer than omfp makes or shows one: ${LIMITS.getValue(key)}."
                Why.NoMode ->
                    "is none of `plain`, `full` and `standalone`. `plain` shows the view alone on a new chat of its " +
                        "workspace, and is what a description without the line gets; `full` shows all of omfp " +
                        "around the view; `standalone` shows the view without any chat."
                Why.NoColour ->
                    "is no colour such as `#27695a`, a `#` and six hex digits. It is the background of the app's icon."
            }
        }

        /** The address of the server is one the app would refuse when typed, for the same reason. */
        class NoServer(val problem: ServerAddress.Problem) : Refusal {
            // The line itself is never repeated: it may hold a password.
            override val explanation get() = "The line `server` of the description " + when (problem) {
                ServerAddress.Problem.Empty, ServerAddress.Problem.NotAnAddress ->
                    "is not a web address. It looks like `omfp.example.com`."
                ServerAddress.Problem.NotSecure ->
                    "is an http address. The app only connects over https, so nobody on the way can read the chats. " +
                        "Only the device's own address is taken as http, such as `http://localhost:7420`."
                ServerAddress.Problem.HoldsCredentials ->
                    "holds a name and a password. Leave them out of the address: the server asks who is there."
            }
        }
    }

    sealed interface Read {
        class App(val app: ViewApp) : Read

        class Refused(val refusal: Refusal) : Read
    }

    /** The lines of a properties file, and which of them it has more than once: the file's own reader keeps the last. */
    private class Lines : Properties() {
        val twice = LinkedHashSet<String>()

        override fun put(key: Any?, value: Any?): Any? {
            if (containsKey(key)) twice += key.toString()
            return super.put(key, value)
        }
    }

    companion object {
        /** More than any description holds, comments included; nothing longer is read. */
        const val MAX_DESCRIPTION_CHARS = 8192

        /** A workspace may be named by its folder. */
        private const val MAX_WORKSPACE_BYTES = 1024

        /** As long as any id omfp makes ([Place]). */
        private const val MAX_VIEW_BYTES = 256

        /** More than fits under an icon. */
        private const val MAX_TITLE_CHARS = 80

        private val KEYS = listOf("workspace", "view", "title", "mode", "server", "colour")
        private val COLOUR = Regex("^#[0-9a-fA-F]{6}$")

        private val NEEDS = mapOf(
            "workspace" to
                "The app opens one view of one workspace, so it needs that workspace's name, id or folder: add " +
                "`workspace = …`.",
            "view" to "The app opens one view of one workspace, so it needs that view's id, as `:view` takes it: add `view = …`.",
            "title" to "Android shows it under the app's icon and omfp names the view's window by it: add `title = …`.",
        )
        private val LIMITS = mapOf(
            "workspace" to "$MAX_WORKSPACE_BYTES bytes as UTF-8",
            "view" to "$MAX_VIEW_BYTES bytes as UTF-8",
            "title" to "$MAX_TITLE_CHARS characters",
        )

        /** A line's name as far as it can be one, and no longer: it is repeated to whoever wrote it. */
        private fun shown(key: String): String =
            key.filter { it in 'a'..'z' || it in 'A'..'Z' || it in '0'..'9' || it in "_.-" }.take(40)

        /** Whether [value] holds what nobody sees: a space at an end, a control character, or half a character. */
        private fun unseen(value: String): Boolean =
            value != value.trim() ||
                value.any { Character.isISOControl(it) || it == '\u2028' || it == '\u2029' } ||
                String(value.toByteArray(Charsets.UTF_8), Charsets.UTF_8) != value

        private fun unusable(key: String, value: String, tooLong: Boolean, step: Boolean): Refusal.Unusable? {
            val why = when {
                value.isEmpty() -> Refusal.Unusable.Why.Empty
                unseen(value) -> Refusal.Unusable.Why.Unseen
                step && (value == "." || value == "..") -> Refusal.Unusable.Why.Steps
                tooLong -> Refusal.Unusable.Why.TooLong
                else -> return null
            }
            return Refusal.Unusable(key, why)
        }

        /**
         * The app that [description] describes, the text of a properties file with the lines `workspace`, `view` and
         * `title`, and `mode`, `server` and `colour` where wanted. Nothing is guessed and nothing is tidied up: a
         * description either says exactly what the app is, or is refused with the reason.
         */
        fun read(description: String): Read {
            fun refused(refusal: Refusal) = Read.Refused(refusal)
            if (description.length > MAX_DESCRIPTION_CHARS) return refused(Refusal.TooLong(description.length))
            val lines = Lines()
            try {
                lines.load(StringReader(description))
            } catch (_: IllegalArgumentException) {
                return refused(Refusal.NotADescription)
            }
            lines.twice.firstOrNull()?.let { return refused(Refusal.Twice(it)) }
            lines.stringPropertyNames().sorted().firstOrNull { it !in KEYS }?.let { return refused(Refusal.Unknown(it)) }

            val workspace = lines.getProperty("workspace") ?: return refused(Refusal.Missing("workspace"))
            val view = lines.getProperty("view") ?: return refused(Refusal.Missing("view"))
            val title = lines.getProperty("title") ?: return refused(Refusal.Missing("title"))
            fun bytes(value: String) = value.toByteArray(Charsets.UTF_8).size
            unusable("workspace", workspace, bytes(workspace) > MAX_WORKSPACE_BYTES, step = true)?.let { return refused(it) }
            unusable("view", view, bytes(view) > MAX_VIEW_BYTES, step = true)?.let { return refused(it) }
            unusable("title", title, title.length > MAX_TITLE_CHARS, step = false)?.let { return refused(it) }

            val mode = when (val named = lines.getProperty("mode")) {
                null -> Mode.Plain
                else -> Mode.entries.firstOrNull { it.key == named }
                    ?: return refused(Refusal.Unusable("mode", Refusal.Unusable.Why.NoMode))
            }
            val server = when (val typed = lines.getProperty("server")) {
                null -> null
                "" -> return refused(Refusal.Unusable("server", Refusal.Unusable.Why.Empty))
                else -> when (val address = ServerAddress.typed(typed)) {
                    is ServerAddress.Typed.Address -> address.server
                    is ServerAddress.Typed.Refused -> return refused(Refusal.NoServer(address.problem))
                }
            }
            lines.getProperty("colour")?.let {
                if (!COLOUR.matches(it)) return refused(Refusal.Unusable("colour", Refusal.Unusable.Why.NoColour))
            }
            return Read.App(ViewApp(workspace, view, title, mode, server))
        }
    }
}

/** Where the app starts on this server: omfp itself, or the view this build is the app of. */
fun ServerAddress.start(app: ViewApp?): String = if (app == null) origin else webOrigin + app.path
