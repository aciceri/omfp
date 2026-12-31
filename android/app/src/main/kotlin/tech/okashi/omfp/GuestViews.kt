package tech.okashi.omfp

import android.annotation.SuppressLint
import android.app.Activity
import android.app.AlertDialog
import android.content.Context
import android.graphics.Bitmap
import android.graphics.Rect
import android.os.Handler
import android.os.Looper
import android.os.Message
import android.util.Base64
import android.util.Log
import android.view.Gravity
import android.view.KeyEvent
import android.view.PixelCopy
import android.view.View
import android.view.ViewGroup
import android.webkit.PermissionRequest
import android.webkit.RenderProcessGoneDetail
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.ProfileStore
import androidx.webkit.ScriptHandler
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import tech.okashi.omfp.core.EditAction
import tech.okashi.omfp.core.Frame
import tech.okashi.omfp.core.GuestEffect
import tech.okashi.omfp.core.GuestEvent
import tech.okashi.omfp.core.GuestSetup
import tech.okashi.omfp.core.Guests
import tech.okashi.omfp.core.Location
import tech.okashi.omfp.core.Scripts
import tech.okashi.omfp.core.ServerAddress
import tech.okashi.omfp.core.Url
import tech.okashi.omfp.core.ViewId
import tech.okashi.omfp.core.allowsGuest
import java.io.ByteArrayOutputStream
import java.util.concurrent.Executors
import kotlin.math.roundToInt

/**
 * Draws the embedded pages of one window: a web view of its own over every `[data-omfp-web-view]` placeholder of
 * omfp's page, where sites that refuse to be framed show too (UI-682 to UI-698, UI-1611, UI-1720 to UI-1725).
 *
 * What is to happen is decided by [Guests], which knows no Android; this class only does it and says what the views
 * report. The pages keep their sign-ins in a store of their own, apart from omfp's, where this device's web view has
 * such stores.
 */
internal class GuestViews(
    private val activity: Activity,
    private val server: ServerAddress,
    private val hostWeb: WebView,
    private val overlay: FrameLayout,
    private val host: WindowHost,
) {
    private var guests = Guests.none(server)
    private val views = HashMap<ViewId, GuestView>()
    private val main = Handler(Looper.getMainLooper())
    private val pending = ArrayDeque<GuestEvent>()
    private var working = false
    private var closed = false

    /**
     * Gives the rules an event and does what they answer. An event that comes while another is worked on waits its
     * turn, so every step is done whole. Answers what was done for this event.
     */
    fun dispatch(event: GuestEvent): List<GuestEffect> {
        if (closed) return emptyList()
        if (working) {
            pending.addLast(event)
            return emptyList()
        }
        working = true
        try {
            val done = step(event)
            while (true) step(pending.removeFirstOrNull() ?: break)
            return done
        } finally {
            working = false
        }
    }

    private fun step(event: GuestEvent): List<GuestEffect> {
        val step = guests.step(event)
        guests = step.guests
        step.effects.forEach(::perform)
        return step.effects
    }

    fun close() {
        closed = true
        main.removeCallbacksAndMessages(null)
        views.values.forEach(GuestView::destroy)
        views.clear()
    }

    private fun perform(effect: GuestEffect) {
        when (effect) {
            is GuestEffect.Create -> views[effect.view] = GuestView(effect.view, effect.setup)
            is GuestEffect.Destroy -> views.remove(effect.view)?.destroy()
            is GuestEffect.Move -> views[effect.view]?.move(effect.frame)
            is GuestEffect.Show -> views[effect.view]?.web?.visibility = View.VISIBLE
            is GuestEffect.Hide -> views[effect.view]?.web?.visibility = View.INVISIBLE
            is GuestEffect.Load -> views[effect.view]?.web?.loadUrl(effect.url.text)
            is GuestEffect.Reload -> views[effect.view]?.web?.reload()
            is GuestEffect.GoBack -> views[effect.view]?.web?.let { if (it.canGoBack()) it.goBack() }
            is GuestEffect.GoForward -> views[effect.view]?.web?.let { if (it.canGoForward()) it.goForward() }
            is GuestEffect.Focus -> views[effect.view]?.web?.requestFocus()
            is GuestEffect.Blur -> hostWeb.requestFocus()
            is GuestEffect.Configure -> views[effect.view]?.configure(effect.setup)
            is GuestEffect.Deliver -> views[effect.view]?.deliver(effect.json)
            is GuestEffect.Edit -> views[effect.view]?.edit(effect.action)
            is GuestEffect.Find -> views[effect.view]?.find(effect.key, effect.text, effect.forward, effect.next)
            is GuestEffect.StopFind -> views[effect.view]?.stopFind()
            is GuestEffect.InsertCss -> views[effect.view]?.let { view ->
                view.web.evaluateJavascript(Scripts.insertCss(effect.css)) { dispatch(GuestEvent.Answered(view.id, effect.key, "null")) }
            }
            is GuestEffect.Capture -> views[effect.view]?.capture()
            // Done where the window is asked for: Android wants its answer there and then.
            is GuestEffect.Redirect -> Unit
            is GuestEffect.StartWait -> views[effect.view]?.startWaiting(effect.seconds)
            is GuestEffect.CancelWait -> views[effect.view]?.stopWaiting()
            is GuestEffect.Report -> hostWeb.evaluateJavascript(Scripts.report(effect.report), null)
        }
    }

    /**
     * One embedded page's view and what Android keeps for it. A window is only made where this device's web view can
     * hear pages and run scripts before them (`ServerWindow.connect`), so these views ask no more.
     */
    @SuppressLint("SetJavaScriptEnabled", "RequiresFeature")
    private inner class GuestView(val id: ViewId, setup: GuestSetup) {
        val web = KeyedWebView(activity)
        private var scripts = emptyList<ScriptHandler>()
        private var listening = false
        private var reply: JavaScriptReplyProxy? = null
        private var finding: Long? = null
        private var waiting: Runnable? = null

        init {
            apart(web)
            web.settings.apply {
                javaScriptEnabled = true
                domStorageEnabled = true
                mediaPlaybackRequiresUserGesture = false
                setSupportMultipleWindows(true)
                javaScriptCanOpenWindowsAutomatically = true
                allowFileAccess = false
                allowContentAccess = false
                setGeolocationEnabled(false)
            }
            passkeys(web)
            web.webViewClient = Pages()
            web.webChromeClient = Chrome()
            web.visibility = View.INVISIBLE
            web.setOnFocusChangeListener { _, focused -> dispatch(GuestEvent.FocusChanged(id, focused)) }
            web.shortcut = { key, event ->
                dispatch(GuestEvent.KeyPressed(id, key, event.isCtrlPressed, event.isAltPressed, event.isShiftPressed, event.isMetaPressed))
                    .any { it is GuestEffect.Report }
            }
            web.setFindListener { active, matches, done ->
                if (done) answerFind("""{"matches":$matches,"active":${if (matches == 0) 0 else active + 1}}""")
            }
            install(setup)
            overlay.addView(web, FrameLayout.LayoutParams(0, 0, Gravity.TOP or Gravity.START))
        }

        /** The scripts and the channel a widget asked for, before the page's own scripts (UI-687). */
        private fun install(setup: GuestSetup) {
            scripts.forEach(ScriptHandler::remove)
            scripts = emptyList()
            if (listening) {
                WebViewCompat.removeWebMessageListener(web, Scripts.GUEST_NATIVE)
                listening = false
                reply = null
            }
            if (setup.channel) {
                WebViewCompat.addWebMessageListener(web, Scripts.GUEST_NATIVE, setOf("*")) { _, message, _, mainFrame, proxy ->
                    // Only the page itself speaks with its widget, not a frame inside it.
                    if (!mainFrame) return@addWebMessageListener
                    val said = message.data ?: return@addWebMessageListener
                    if (said == Scripts.GUEST_HELLO) reply = proxy else dispatch(GuestEvent.Said(id, said))
                }
                listening = true
            }
            val all = (if (setup.channel) listOf(Scripts.guestChannel) else emptyList()) + setup.scripts.map(Scripts::topFrameOnly)
            scripts = all.map { WebViewCompat.addDocumentStartJavaScript(web, it, setOf("*")) }
        }

        fun configure(setup: GuestSetup) {
            install(setup)
            web.reload()
        }

        fun deliver(json: String) {
            reply?.postMessage(json)
        }

        fun move(frame: Frame) {
            // A placeholder is measured in the page's pixels, a view in the screen's.
            val density = activity.resources.displayMetrics.density
            val params = web.layoutParams as FrameLayout.LayoutParams
            params.leftMargin = (frame.x * density).roundToInt()
            params.topMargin = (frame.y * density).roundToInt()
            params.width = (frame.width * density).roundToInt()
            params.height = (frame.height * density).roundToInt()
            web.layoutParams = params
        }

        fun edit(action: EditAction) {
            // Android's web view has no call for these, but it knows the keys.
            val code = when (action) {
                EditAction.Cut -> KeyEvent.KEYCODE_X
                EditAction.Copy -> KeyEvent.KEYCODE_C
                EditAction.Paste -> KeyEvent.KEYCODE_V
                EditAction.SelectAll -> KeyEvent.KEYCODE_A
            }
            for (press in listOf(KeyEvent.ACTION_DOWN, KeyEvent.ACTION_UP)) {
                web.plainKey(KeyEvent(0, 0, press, code, 0, KeyEvent.META_CTRL_ON or KeyEvent.META_CTRL_LEFT_ON))
            }
        }

        fun find(key: Long, text: String, forward: Boolean, next: Boolean) {
            answerFind("null")
            finding = key
            if (next) web.findNext(forward) else web.findAllAsync(text)
        }

        fun stopFind() {
            answerFind("null")
            web.clearMatches()
        }

        private fun answerFind(valueJson: String) {
            val key = finding ?: return
            finding = null
            dispatch(GuestEvent.Answered(id, key, valueJson))
        }

        /** The page as the screen shows it, for the placeholder to show while something lies over it (UI-688). */
        fun capture() {
            val window = activity.window
            val corner = IntArray(2)
            web.getLocationInWindow(corner)
            val area = Rect(corner[0], corner[1], corner[0] + web.width, corner[1] + web.height)
            if (area.isEmpty || !web.isAttachedToWindow) return answer(null)
            val picture = Bitmap.createBitmap(area.width(), area.height(), Bitmap.Config.ARGB_8888)
            try {
                PixelCopy.request(window, area, picture, { result ->
                    if (result != PixelCopy.SUCCESS) return@request answer(null)
                    encoder.execute {
                        val bytes = ByteArrayOutputStream()
                        picture.compress(Bitmap.CompressFormat.JPEG, 80, bytes)
                        picture.recycle()
                        val dataUrl = "data:image/jpeg;base64," + Base64.encodeToString(bytes.toByteArray(), Base64.NO_WRAP)
                        main.post { answer(dataUrl) }
                    }
                }, main)
            } catch (_: IllegalArgumentException) {
                // The window has nothing drawn yet.
                answer(null)
            }
        }

        private fun answer(dataUrl: String?) {
            if (views[id] === this) dispatch(GuestEvent.Captured(id, dataUrl))
        }

        fun startWaiting(seconds: Long) {
            stopWaiting()
            waiting = Runnable { dispatch(GuestEvent.WaitExpired(id)) }.also { main.postDelayed(it, seconds * 1000) }
        }

        fun stopWaiting() {
            waiting?.let(main::removeCallbacks)
            waiting = null
        }

        fun destroy() {
            stopWaiting()
            web.shortcut = null
            web.onFocusChangeListener = null
            overlay.removeView(web)
            web.destroy()
        }

        private fun location(url: String) = Location(url, web.canGoBack(), web.canGoForward())

        private inner class Pages : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                // A frame inside the page goes where the page sends it; the page itself never goes to omfp's own
                // pages, nor into another app.
                if (!request.isForMainFrame) return false
                val url = Url.parse(request.url.toString())
                if (url != null && server.allowsGuest(url)) return false
                Log.i(TAG, "refused an embedded page with scheme ${url?.scheme ?: "none"}")
                return true
            }

            override fun doUpdateVisitedHistory(view: WebView, url: String, isReload: Boolean) {
                // Also when the page changes its address itself (UI-685). Posted: the history is new only afterwards.
                main.post { if (views[id] === this@GuestView) dispatch(GuestEvent.Navigated(id, location(url))) }
            }

            override fun onPageFinished(view: WebView, url: String) {
                dispatch(GuestEvent.Navigated(id, location(url)))
                dispatch(GuestEvent.Loaded(id))
            }

            override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                Log.i(TAG, "an embedded page's process ended; its placeholder is told that it closed")
                main.post { dispatch(GuestEvent.Closed(id)) }
                return true
            }
        }

        private inner class Chrome : WebChromeClient() {
            override fun onCreateWindow(view: WebView, isDialog: Boolean, isUserGesture: Boolean, resultMsg: Message): Boolean {
                // A tapped link says where it leads; a script's window does not yet.
                val hit = view.hitTestResult
                val link = hit.extra?.takeIf {
                    hit.type == WebView.HitTestResult.SRC_ANCHOR_TYPE || hit.type == WebView.HitTestResult.SRC_IMAGE_ANCHOR_TYPE
                }?.let(Url::parse)
                val done = dispatch(GuestEvent.WindowAsked(id, link))
                val child = done.filterIsInstance<GuestEffect.Create>().firstOrNull { it.opener == id }?.let { views[it.view] }
                if (child != null) {
                    (resultMsg.obj as WebView.WebViewTransport).webView = child.web
                    resultMsg.sendToTarget()
                    return true
                }
                if (done.any { it is GuestEffect.Redirect }) {
                    WindowProbe(activity, resultMsg) { url -> dispatch(GuestEvent.WindowNamed(id, url)) }
                    return true
                }
                return false
            }

            override fun onCloseWindow(window: WebView) {
                dispatch(GuestEvent.Closed(id))
            }

            /** Another site's page asks the person each time; it never inherits what omfp's own page may do. */
            override fun onPermissionRequest(request: PermissionRequest) {
                val audio = PermissionRequest.RESOURCE_AUDIO_CAPTURE
                if (audio !in request.resources || activity.isFinishing) return request.deny()
                AlertDialog.Builder(activity)
                    .setMessage(activity.getString(R.string.microphone_question, request.origin.host ?: request.origin.toString()))
                    .setPositiveButton(R.string.allow) { _, _ ->
                        host.withMicrophone { granted -> if (granted) request.grant(arrayOf(audio)) else request.deny() }
                    }
                    .setNegativeButton(R.string.deny) { _, _ -> request.deny() }
                    .setOnCancelListener { request.deny() }
                    .show()
            }

            override fun onShowFileChooser(view: WebView, callback: ValueCallback<Array<android.net.Uri>>, params: FileChooserParams): Boolean =
                host.chooseFiles(callback, params)

            override fun onShowCustomView(view: View, callback: CustomViewCallback) = host.enterFullscreen(view, callback)

            override fun onHideCustomView() = host.leaveFullscreen()
        }
    }

    private companion object {
        /** The name of the store that embedded pages keep their sign-ins in. */
        const val PROFILE = "embedded"

        /** Turns pictures into text off the thread that draws. */
        val encoder = Executors.newSingleThreadExecutor()

        /** Keeps the view's cookies and storage apart from omfp's own, where this device's web view can (UI-682). */
        fun apart(web: WebView) {
            if (!WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)) return
            ProfileStore.getInstance().getOrCreateProfile(PROFILE)
            WebViewCompat.setProfile(web, PROFILE)
        }
    }
}

/**
 * A web view that asks before it takes a key of a hardware keyboard: a widget may have reserved it (UI-1611). The
 * release of a key that was taken is taken too.
 */
internal class KeyedWebView(context: Context) : WebView(context) {
    var shortcut: ((key: String, event: KeyEvent) -> Boolean)? = null
    private val taken = HashSet<Int>()

    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        when (event.action) {
            KeyEvent.ACTION_DOWN -> {
                if (event.keyCode in taken) return true
                val key = webKey(event)
                if (key != null && shortcut?.invoke(key, event) == true) {
                    taken += event.keyCode
                    return true
                }
            }
            KeyEvent.ACTION_UP -> if (taken.remove(event.keyCode)) return true
        }
        return super.dispatchKeyEvent(event)
    }

    /** A key for the page itself, whatever a widget reserved. */
    fun plainKey(event: KeyEvent): Boolean = super.dispatchKeyEvent(event)

    private companion object {
        /** The name a web page knows the key by (`KeyboardEvent.key`), without what the modifiers make of it. */
        fun webKey(event: KeyEvent): String? = when (event.keyCode) {
            KeyEvent.KEYCODE_ESCAPE -> "Escape"
            KeyEvent.KEYCODE_ENTER, KeyEvent.KEYCODE_NUMPAD_ENTER -> "Enter"
            KeyEvent.KEYCODE_TAB -> "Tab"
            KeyEvent.KEYCODE_DEL -> "Backspace"
            KeyEvent.KEYCODE_FORWARD_DEL -> "Delete"
            KeyEvent.KEYCODE_DPAD_UP -> "ArrowUp"
            KeyEvent.KEYCODE_DPAD_DOWN -> "ArrowDown"
            KeyEvent.KEYCODE_DPAD_LEFT -> "ArrowLeft"
            KeyEvent.KEYCODE_DPAD_RIGHT -> "ArrowRight"
            KeyEvent.KEYCODE_MOVE_HOME -> "Home"
            KeyEvent.KEYCODE_MOVE_END -> "End"
            KeyEvent.KEYCODE_PAGE_UP -> "PageUp"
            KeyEvent.KEYCODE_PAGE_DOWN -> "PageDown"
            KeyEvent.KEYCODE_SPACE -> " "
            in KeyEvent.KEYCODE_F1..KeyEvent.KEYCODE_F12 -> "F${event.keyCode - KeyEvent.KEYCODE_F1 + 1}"
            else -> event.getUnicodeChar(0).takeIf { it > 0 && it and android.view.KeyCharacterMap.COMBINING_ACCENT == 0 }
                ?.let { String(Character.toChars(it)) }
        }
    }
}
