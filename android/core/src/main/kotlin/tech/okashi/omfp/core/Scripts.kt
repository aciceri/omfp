package tech.okashi.omfp.core

import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/** What the app says about a window, which no page can see by itself (UI-2110, UI-2114). */
data class AppWord(
    /** A hardware keyboard is in use: attached, and no on-screen keyboard is up. */
    val keyboard: Boolean,
    /** The app opens further windows: a tablet does, a phone has one. */
    val windows: Boolean,
)

/** The scripts the app runs in pages, built here so that what goes into them is quoted in one place. */
object Scripts {
    /** The name under which omfp's own page finds the app. */
    const val HOST_NATIVE = "__omfpAndroid"

    /** The name under which an embedded page's script finds the app. */
    const val GUEST_NATIVE = "__omfpGuest"

    /** What an embedded page's script posts first, so that the app can answer it; no JSON reads like it. */
    const val GUEST_HELLO = ""

    /** How many of a placeholder's last events are kept for a widget that comes back to it (UI-1723). */
    private const val RECORDED_EVENTS = 50

    private val hostBridge: String by lazy {
        // By its whole path: a release build renames this class, and a path beside it would move along.
        val name = "/tech/okashi/omfp/core/host-bridge.js"
        checkNotNull(Scripts::class.java.getResourceAsStream(name)) {
            "The app is built without $name, the script that connects omfp's page with the app. Without it no window " +
                "could keep its place or show an embedded page, so the build is broken and must be made again."
        }.use { it.readBytes().toString(Charsets.UTF_8) }
    }

    /** The script for omfp's own page, with the facts of this window in it. */
    fun host(server: ServerAddress, word: AppWord): String {
        val facts = buildJsonObject {
            put("origin", server.webOrigin)
            put("native", HOST_NATIVE)
            put("keyboard", word.keyboard)
            put("windows", word.windows)
            put("maxMessage", GuestLimits.MAX_MESSAGE_BYTES)
            put("recorded", RECORDED_EVENTS)
        }
        return hostBridge.replace("__OMFP__", facts.toString())
    }

    /** Tells a page that is already up what changed about its window (`omfp-ios-changed`, UI-2110). */
    fun tell(word: AppWord): String =
        "window.omfpIos = { keyboard: ${word.keyboard}, windows: ${word.windows} };" +
            "window.dispatchEvent(new Event(\"omfp-ios-changed\"));"

    /** One report to a placeholder, as a call of the page's `__omfpWebViews`. */
    fun report(report: HostReport): String {
        val id = Json.quote(report.slot.text)
        val call = when (report) {
            is HostReport.Navigated -> with(report.location) { "navigated($id, ${Json.quote(url)}, $canGoBack, $canGoForward)" }
            is HostReport.Loaded -> "loaded($id)"
            is HostReport.Message -> "message($id, ${Json.quote(report.json)})"
            is HostReport.Opened ->
                "opened($id, ${Json.quote(report.url)}, true, ${report.popup?.let { Json.quote(it.text) } ?: "undefined"})"
            is HostReport.Closed -> "closed($id)"
            is HostReport.Focused -> "focused($id, ${report.focused})"
            is HostReport.Shortcut -> "shortcut($id, ${Json.quote(report.id)})"
            // The value is JSON that the app wrote itself, or `null`.
            is HostReport.Answered -> "answered($id, ${report.key}, ${report.valueJson})"
            is HostReport.Freeze -> "freeze($id, ${Json.quote(report.dataUrl)})"
            is HostReport.Thaw -> "thaw($id)"
        }
        return "window.__omfpWebViews?.$call"
    }

    /**
     * `window.omfp` of an embedded page (UI-687): `post` reaches the widget, `listen` hears it. Android hands the page
     * an object that only the app can answer through, so no page can forge what its widget says.
     */
    val guestChannel: String = """
        (() => {
          if (window.top !== window) return;
          const native = window[${Json.quote(GUEST_NATIVE)}];
          if (!native) return;
          const post = native.postMessage.bind(native);
          const stringify = JSON.stringify;
          const parse = JSON.parse;
          const listeners = new Set();
          native.onmessage = (event) => {
            let data;
            try { data = parse(event.data); } catch { return; }
            for (const listener of [...listeners]) {
              try { listener(data); } catch (error) { console.error(error); }
            }
          };
          Object.defineProperty(window, "omfp", {
            value: Object.freeze({
              post(data) {
                const json = stringify(data);
                if (json === undefined) throw new TypeError("omfp.post: the data has no JSON form");
                if (json.length > ${GuestLimits.MAX_MESSAGE_BYTES}) return;
                post(json);
              },
              listen(listener) {
                if (typeof listener !== "function") return () => {};
                listeners.add(listener);
                return () => { listeners.delete(listener); };
              }
            }),
            configurable: false,
            enumerable: true,
            writable: false
          });
          post(${Json.quote(GUEST_HELLO)});
        })();
    """.trimIndent()

    /**
     * A widget's script for the top frame only: Android runs a script in every frame. Its `var` and its functions are
     * the page's as before; a `let`, `const` or `class` at its top stays its own.
     */
    fun topFrameOnly(script: String): String = "if (window.top === window) {\n$script\n}"

    /** Adds a style sheet to the page (`insertCSS`). Adopted sheets are not held back by a page's own security policy. */
    fun insertCss(css: String): String = """
        (() => {
          const css = ${Json.quote(css)};
          try {
            const sheet = new CSSStyleSheet();
            sheet.replaceSync(css);
            document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
          } catch {
            const style = document.createElement("style");
            style.dataset.omfpInjected = "";
            style.textContent = css;
            (document.head || document.documentElement).appendChild(style);
          }
        })();
    """.trimIndent()
}
