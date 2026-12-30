package tech.okashi.omfp

import android.annotation.SuppressLint
import android.app.Activity
import android.graphics.Color
import android.net.http.SslError
import android.os.Handler
import android.os.Looper
import android.os.Message
import android.util.Log
import android.view.View
import android.view.ViewGroup
import android.webkit.PermissionRequest
import android.webkit.RenderProcessGoneDetail
import android.webkit.SslErrorHandler
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import androidx.webkit.ScriptHandler
import androidx.webkit.WebSettingsCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import tech.okashi.omfp.core.AppWord
import tech.okashi.omfp.core.GuestEvent
import tech.okashi.omfp.core.HostMessage
import tech.okashi.omfp.core.Place
import tech.okashi.omfp.core.Route
import tech.okashi.omfp.core.Scripts
import tech.okashi.omfp.core.ServerAddress
import tech.okashi.omfp.core.Url
import tech.okashi.omfp.core.ViewApp
import tech.okashi.omfp.core.WindowPlace
import tech.okashi.omfp.core.page
import tech.okashi.omfp.core.place
import tech.okashi.omfp.core.start

/**
 * One web view on one server, and the system's sign-in window when that server sends the person elsewhere.
 *
 * The sign-in runs in the browser's own window, apart from this app: passkeys work there for any site, and this app
 * cannot see what is typed. The server ends it by opening `omfp:///path?query`, which is then opened in the web view.
 * The secret half of the sign-in stays in the web view's cookie, so the answer is worthless to anybody else (as PKCE,
 * RFC 8252).
 *
 * The page and the window tell each other what neither sees alone, in the words the iOS app uses
 * (`ui/packages/app/src/sdk/ios-app.ts`): the window sets `window.omfpIos`, the page posts its place to `omfpPlace`.
 */
@SuppressLint("SetJavaScriptEnabled")
internal class ServerWindow(
    private val activity: Activity,
    private val server: ServerAddress,
    /** The view this build is the app of, where the window starts; `null` in omfp itself. */
    private val app: ViewApp?,
    place: WindowPlace?,
    private var word: AppWord,
    private val host: WindowHost,
) {
    private val frame = FrameLayout(activity)
    private val web = WebView(activity)
    private val overlay = FrameLayout(activity)
    private val panel = ProblemPanel(activity, ::recover, host.changeAddress)
    private val guests = GuestViews(activity, server, web, overlay, host)
    private val main = Handler(Looper.getMainLooper())

    val view: View get() = frame

    private var problem: Problem? = null
        set(value) {
            field = value
            panel.show(value)
            // The page's colour is not the panel's; the page says its own again once it is back.
            if (value != null) host.paint(null)
        }
    private var place: Place? = place?.place
    private var loading = false
    private var signingIn = false
    private var closed = false
    private var script: ScriptHandler? = null

    /** How often the page said something the app does not act on; the first few are explained in the log. */
    private var refusals = 0

    init {
        frame.addView(web, ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
        // Embedded pages lie over omfp's page, exactly where its placeholders are; a touch beside them goes through.
        frame.addView(overlay, ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
        frame.addView(panel.view, ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
        web.setBackgroundColor(Color.TRANSPARENT)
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
        if (connect()) open(server.page(place, app)) else outdated()
    }

    /** Lets omfp's page, and no other, speak with the app; `false` where this device's web view cannot. */
    @SuppressLint("RequiresFeature")
    private fun connect(): Boolean {
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER) ||
            !WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)
        ) {
            return false
        }
        WebViewCompat.addWebMessageListener(web, Scripts.HOST_NATIVE, setOf(server.webOrigin)) { _, message, origin, mainFrame, _ ->
            // Only the top frame of the server's own origin drives the app (UI-682, DMN-182); the web view was told
            // so, and what it says is checked once more.
            val from = Url.parse(origin.toString())
            if (closed || !mainFrame || from == null || !server.holds(from)) return@addWebMessageListener
            message.data?.let(::heard)
        }
        script = WebViewCompat.addDocumentStartJavaScript(web, Scripts.host(server, word), setOf(server.webOrigin))
        return true
    }

    private fun outdated() {
        Log.e(TAG, "this device's web view has no message listener or no document-start scripts")
        problem = Problem(
            Problem.Kind.Outdated, activity.getString(R.string.outdated_title), activity.getString(R.string.outdated_detail),
            activity.getString(R.string.outdated_action),
        )
    }

    private fun heard(text: String) {
        when (val read = HostMessage.read(text)) {
            is HostMessage.Read.Refused -> {
                refusals += 1
                if (refusals <= EXPLAINED_REFUSALS) Log.w(TAG, read.refusal.explanation)
            }
            is HostMessage.Read.Message -> when (val message = read.message) {
                // A new page of omfp begins: its placeholders are all new.
                HostMessage.Started -> guests.dispatch(GuestEvent.HostReloaded)
                is HostMessage.Moved -> {
                    place = message.place
                    host.moved(message.place)
                }
                is HostMessage.Painted -> host.paint(Color.rgb(message.red, message.green, message.blue))
                is HostMessage.OpenExternal -> host.openExternal(message.url)
                is HostMessage.Sync -> {
                    if (message.dropped > 0) Log.w(TAG, "omfp's page shows ${message.dropped} more embedded pages than a window draws")
                    guests.dispatch(message)
                }
                is HostMessage.ForGuests -> guests.dispatch(message)
            }
        }
    }

    /** What no page can see by itself changed (UI-2110): a page that is up hears it, and the next one starts with it. */
    @SuppressLint("RequiresFeature")
    fun tell(word: AppWord) {
        if (word == this.word || closed) return
        this.word = word
        script?.let {
            it.remove()
            script = WebViewCompat.addDocumentStartJavaScript(web, Scripts.host(server, word), setOf(server.webOrigin))
        }
        val at = web.url?.let(Url::parse)
        if (at != null && server.holds(at)) web.evaluateJavascript(Scripts.tell(word), null)
    }

    /** Opens another window on this one's chat; none on a phone, nor before omfp told where it is. */
    val openAnother: (() -> Unit)?
        get() {
            val open = host.openWindow ?: return null
            val place = place ?: return null
            return { open(place) }
        }

    /** The person asked for the page again. One that is up comes back to its own chat by itself. */
    fun reload() {
        if (problem != null || web.url == null) return recover()
        loading = true
        web.reload()
    }

    private fun recover() {
        if (problem?.kind == Problem.Kind.Outdated) {
            if (connect()) problem = null else return
        }
        problem = null
        guests.dispatch(GuestEvent.HostReloaded)
        open(server.start(app))
    }

    /** Back in front: a page that failed while the device was offline is tried again. A page that is up reconnects by itself. */
    fun shown() {
        if (problem?.kind == Problem.Kind.Unreachable) recover()
    }

    /** The system's back: what the page itself put into its history, such as an open sheet, is closed. */
    fun back(probe: Boolean = false) {
        if (!probe && web.canGoBack()) web.goBack()
        host.canGoBack(web.canGoBack())
    }

    fun close() {
        closed = true
        main.removeCallbacksAndMessages(null)
        guests.close()
        frame.removeAllViews()
        web.destroy()
    }

    private fun open(url: String) {
        loading = true
        // A page this app opens is where the window starts: nothing before it is to go back to.
        fresh = true
        web.loadUrl(url)
    }

    private var fresh = false

    private fun signIn(url: Url) {
        if (signingIn) return
        signingIn = true
        if (!host.signIn(url)) {
            signingIn = false
            problem = signedOut(R.string.signed_out_no_browser)
        }
    }

    private fun signedOut(detail: Int) = Problem(
        Problem.Kind.SignedOut, activity.getString(R.string.signed_out_title), activity.getString(detail),
        activity.getString(R.string.signed_out_action),
    )

    /** The sign-in window closed without an address to go on with. One that came another way has already won. */
    fun signInEnded(cancelled: Boolean) {
        if (!signingIn) return
        signingIn = false
        Log.w(TAG, "sign-in ended without a page; cancelled: $cancelled")
        problem = signedOut(if (cancelled) R.string.signed_out_cancelled else R.string.signed_out_unfinished)
    }

    /** The address the sign-in ended on. It holds a one-time code, so it is never logged. */
    fun returned(returned: Url?) {
        signingIn = false
        val page = returned?.let { server.page(returned = it) }
        if (page == null) {
            Log.w(TAG, "sign-in ended on an address that names no page of this server; answered: ${returned != null}")
            problem = signedOut(R.string.signed_out_unfinished)
            return
        }
        problem = null
        open(page.text)
    }

    private fun failed(detail: String) {
        loading = false
        Log.e(TAG, "load failed: $detail")
        problem = Problem(
            Problem.Kind.Unreachable, activity.getString(R.string.unreachable_title),
            activity.getString(R.string.unreachable_detail, server.host, detail), activity.getString(R.string.unreachable_action),
        )
    }

    private inner class Pages : WebViewClient() {
        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            val url = Url.parse(request.url.toString()) ?: return true
            val mainFrame = request.isForMainFrame
            val route = server.route(
                url, mainFrame, loading = loading || request.isRedirect, tapped = request.hasGesture() && !request.isRedirect,
            )
            if (mainFrame) loading = route == Route.Here
            when (route) {
                Route.Here -> return false
                Route.SignIn -> signIn(url)
                Route.Browser -> host.openExternal(url)
                Route.Refuse -> Log.i(TAG, "refused a page with scheme ${url.scheme ?: "none"}")
            }
            return true
        }

        override fun onPageCommitVisible(view: WebView, url: String) {
            // Also Android's own page about a failed load, which stays behind the problem shown over it.
            loading = false
        }

        override fun onPageFinished(view: WebView, url: String) {
            if (fresh) {
                fresh = false
                view.clearHistory()
            }
            host.canGoBack(view.canGoBack())
        }

        override fun doUpdateVisitedHistory(view: WebView, url: String, isReload: Boolean) {
            // Posted: the history is the new one only after this call.
            main.post { if (!closed) host.canGoBack(view.canGoBack()) }
        }

        override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
            // A load this app itself stopped to open the sign-in or a link is no failure, nor is a part of a page.
            if (!request.isForMainFrame || signingIn) return
            val at = Url.parse(request.url.toString())
            if (at == null || !server.holds(at)) return
            failed(error.description.toString())
        }

        @SuppressLint("WebViewClientOnReceivedSslError")
        override fun onReceivedSslError(view: WebView, handler: SslErrorHandler, error: SslError) {
            handler.cancel()
            val at = Url.parse(error.url)
            if (at == null || !server.holds(at)) return
            loading = false
            Log.e(TAG, "the server's certificate was not accepted: ${error.primaryError}")
            problem = Problem(
                Problem.Kind.Unreachable, activity.getString(R.string.unreachable_title),
                activity.getString(R.string.unreachable_untrusted, server.host), activity.getString(R.string.unreachable_action),
            )
        }

        override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
            // The view is of no use any more; the activity makes the window anew, at its place.
            main.post { if (!closed) host.rebuild() }
            return true
        }
    }

    private inner class Chrome : WebChromeClient() {
        override fun onReceivedTitle(view: WebView, title: String?) {
            host.named((title ?: "").removeSuffix(" — omfp").takeUnless { it == "omfp" } ?: "")
        }

        /** A new window: omfp on another chat, or a link meant for the browser. */
        override fun onCreateWindow(view: WebView, isDialog: Boolean, isUserGesture: Boolean, resultMsg: Message): Boolean {
            WindowProbe(activity, resultMsg) { url ->
                val place = server.place(opened = url)
                val open = host.openWindow
                if (place != null && open != null) {
                    open(place)
                } else if (server.route(url, mainFrame = null, loading = false, tapped = true) == Route.Browser) {
                    host.openExternal(url)
                }
            }
            return true
        }

        /** The person is asked by Android once for the app; this server's own page is not asked about again. */
        override fun onPermissionRequest(request: PermissionRequest) {
            val from = Url.parse(request.origin.toString())
            val audio = PermissionRequest.RESOURCE_AUDIO_CAPTURE
            if (from == null || !server.holds(from) || audio !in request.resources) return request.deny()
            host.withMicrophone { granted -> if (granted) request.grant(arrayOf(audio)) else request.deny() }
        }

        override fun onShowFileChooser(view: WebView, callback: ValueCallback<Array<android.net.Uri>>, params: FileChooserParams): Boolean =
            host.chooseFiles(callback, params)

        override fun onShowCustomView(view: View, callback: CustomViewCallback) = host.enterFullscreen(view, callback)

        override fun onHideCustomView() = host.leaveFullscreen()
    }

    private companion object {
        const val EXPLAINED_REFUSALS = 8
    }
}

/**
 * Lets pages of the sign-in services that name this app use their passkeys (README.md); Android refuses every other
 * site by itself. Without this a page is refused every passkey, and usually says that its window was closed.
 */
internal fun passkeys(web: WebView) {
    if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_AUTHENTICATION)) {
        WebSettingsCompat.setWebAuthenticationSupport(web.settings, WebSettingsCompat.WEB_AUTHENTICATION_SUPPORT_FOR_APP)
    }
}

/**
 * Finds out where a page wants its new window to go. Android only says that a window is wanted; a view that is never
 * shown takes the window, hears its first address and goes away.
 */
internal class WindowProbe(activity: Activity, message: Message, private val named: (Url) -> Unit) {
    private val probe = WebView(activity)
    private val main = Handler(Looper.getMainLooper())
    private var done = false

    init {
        probe.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                finish(request.url.toString())
                return true
            }

            override fun onPageStarted(view: WebView, url: String, favicon: android.graphics.Bitmap?) {
                view.stopLoading()
                finish(url)
            }

            override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                finish(null)
                return true
            }
        }
        (message.obj as WebView.WebViewTransport).webView = probe
        message.sendToTarget()
        // A window that never goes anywhere is not kept.
        main.postDelayed({ finish(null) }, WAIT_MS)
    }

    private fun finish(address: String?) {
        if (done) return
        done = true
        main.removeCallbacksAndMessages(null)
        address?.let(Url::parse)?.let(named)
        main.post { probe.destroy() }
    }

    private companion object {
        const val WAIT_MS = 10_000L
    }
}
