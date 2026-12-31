package tech.okashi.omfp

import android.Manifest
import android.annotation.SuppressLint
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.SharedPreferences
import android.content.pm.ApplicationInfo
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.PersistableBundle
import android.util.Log
import android.util.TypedValue
import android.view.KeyEvent
import android.view.KeyboardShortcutGroup
import android.view.KeyboardShortcutInfo
import android.view.Menu
import android.view.View
import android.view.ViewGroup
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebView
import android.widget.FrameLayout
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.browser.auth.AuthTabIntent
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import tech.okashi.omfp.core.AppWord
import tech.okashi.omfp.core.Place
import tech.okashi.omfp.core.ServerAddress
import tech.okashi.omfp.core.Url
import tech.okashi.omfp.core.ViewApp
import tech.okashi.omfp.core.ViewAppFile
import tech.okashi.omfp.core.WindowId
import tech.okashi.omfp.core.WindowPlace
import tech.okashi.omfp.core.at
import java.io.FileNotFoundException
import java.util.UUID

internal const val TAG = "omfp"

/**
 * One window of omfp on a phone or a tablet: asks for the server's address, then shows that server. Who may enter is
 * the server's to say. A tablet opens as many windows as the person likes, and the system keeps the place of each.
 *
 * A build made from the description of a view is the app of that view (README.md, "A view as an app"): its windows
 * start on the view where omfp's start on omfp, and it asks for no address when its description names the server.
 */
class OmfpActivity : ComponentActivity(), WindowHost {
    private lateinit var root: FrameLayout
    private lateinit var settings: SharedPreferences

    /** The view this build is the app of; `null` in omfp itself. */
    private var app: ViewApp? = null

    /** Why this build's description of its view cannot be read. The build checks it, so this is a fault of the build. */
    private var misbuilt: ViewApp.Refusal? = null
    private var server: ServerAddress? = null
    private var window: ServerWindow? = null
    private var screen: View? = null

    /** This window's own name and, once omfp told it, where it is. Both are kept by the system. */
    private var id: WindowId = freshWindow()
    private var place: WindowPlace? = null
    private var softKeyboard = false
    private var fullscreen: Pair<View, WebChromeClient.CustomViewCallback>? = null

    private var files: ValueCallback<Array<Uri>>? = null
    private val fileChooser = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        files?.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(result.resultCode, result.data))
        files = null
    }

    private var microphone: ((Boolean) -> Unit)? = null
    private val microphonePermission = registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        microphone?.invoke(granted)
        microphone = null
    }

    private val signInWindow = AuthTabIntent.registerActivityResultLauncher(this) { result ->
        SignIn.ended(this, id)
        when (result.resultCode) {
            AuthTabIntent.RESULT_OK -> window?.returned(result.resultUri?.toString()?.let(Url::parse))
            // A browser without a sign-in window of its own answers through ReturnActivity, which closes the browser's
            // page first: that looks like the person closing it. The answer is on its way, so this waits for it.
            AuthTabIntent.RESULT_CANCELED -> root.post { window?.signInEnded(cancelled = true) }
            else -> window?.signInEnded(cancelled = false)
        }
    }

    private val back = object : OnBackPressedCallback(false) {
        override fun handleOnBackPressed() {
            if (fullscreen != null) leaveFullscreen() else window?.back()
        }
    }

    private val addressChanged = SharedPreferences.OnSharedPreferenceChangeListener { _, key -> if (key == ADDRESS) show() }

    /** What the system kept across a restart of the device, when it has any: Android then starts the window here. */
    private var acrossRestart: PersistableBundle? = null

    override fun onCreate(savedInstanceState: Bundle?, persistentState: PersistableBundle?) {
        acrossRestart = persistentState
        // Android's own goes on to the other `onCreate`, which makes the window, once.
        super.onCreate(savedInstanceState, persistentState)
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        create(
            savedInstanceState?.getString(PLACE) ?: acrossRestart?.getString(PLACE),
            savedInstanceState?.getString(WINDOW) ?: acrossRestart?.getString(WINDOW),
        )
    }

    private fun create(keptPlace: String?, keptWindow: String?) {
        WindowCompat.setDecorFitsSystemWindows(getWindow(), false)
        // A debug build's pages can be inspected from a computer (chrome://inspect), a release's cannot.
        if (applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE != 0) WebView.setWebContentsDebuggingEnabled(true)
        settings = getSharedPreferences("omfp", MODE_PRIVATE)
        when (val built = built()) {
            null -> Unit
            is ViewApp.Read.App -> app = built.app
            is ViewApp.Read.Refused -> {
                Log.e(TAG, "this build's description of its view cannot be read: ${built.refusal.explanation}")
                misbuilt = built.refusal
            }
        }
        // A window the system brings back carries what it kept; one this app just opened carries its place. Any app
        // can start this activity with a place of its choosing, so only a window this app asked for is believed.
        place = (keptPlace ?: intent.getStringExtra(PLACE))?.let(WindowPlace::fromKept)
            ?.takeIf { keptPlace != null || expected.remove(it.window) }
        id = place?.window ?: keptWindow?.let(WindowId::of) ?: freshWindow()

        root = FrameLayout(this)
        setContentView(root)
        ViewCompat.setOnApplyWindowInsetsListener(root) { view, insets ->
            // The page ends where the system's bars, a camera cutout or the keyboard begin (UI-424).
            val around = insets.getInsets(
                WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout() or WindowInsetsCompat.Type.ime(),
            )
            view.setPadding(around.left, around.top, around.right, around.bottom)
            softKeyboard = insets.isVisible(WindowInsetsCompat.Type.ime())
            window?.tell(word())
            WindowInsetsCompat.CONSUMED
        }
        onBackPressedDispatcher.addCallback(this, back)
        settings.registerOnSharedPreferenceChangeListener(addressChanged)
        night = resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK == Configuration.UI_MODE_NIGHT_YES
        asked(intent)
        show()
    }

    /** What the app's icon offers when it is touched and held (res/xml/shortcuts.xml). */
    private fun asked(intent: Intent) {
        if (intent.action != CHANGE_ADDRESS) return
        // Once: the system hands the same intent to the window again when it brings the window back.
        setIntent(Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER).setClass(this, OmfpActivity::class.java))
        changeAddress?.invoke()
    }

    /** What the build says of the view it is the app of; `null` in omfp itself, which was told of none. */
    private fun built(): ViewApp.Read? = try {
        assets.open(ViewAppFile.NAME).use { ViewApp.read(it.readBytes().toString(Charsets.UTF_8)) }
    } catch (_: FileNotFoundException) {
        null
    }

    /** The address screen, or the server the address names. */
    private fun show() {
        misbuilt?.let { refusal ->
            // Nothing is opened in place of the view the build was made for.
            if (screen == null) {
                paint(null)
                screen = misbuiltScreen(this, refusal.explanation).also(root::addView)
            }
            return
        }
        val typed = settings.getString(ADDRESS, "") ?: ""
        val now = app?.server ?: (ServerAddress.typed(typed) as? ServerAddress.Typed.Address)?.server
        if (screen != null && now == server && (now == null) == (window == null)) return
        closeWindow()
        server = now
        if (now == null) {
            paint(null)
            title = getString(R.string.app_name)
            screen = addressScreen(this) { chosen -> settings.edit().putString(ADDRESS, chosen.origin).apply() }
            root.addView(screen)
        } else {
            open(now)
        }
    }

    private fun open(server: ServerAddress) {
        closeWindow()
        paint(null)
        val opened = ServerWindow(this, server, app, place?.takeIf { it.origin == server.origin }, word(), this)
        window = opened
        screen = opened.view
        root.addView(opened.view, ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
    }

    private fun closeWindow() {
        leaveFullscreen()
        screen?.let(root::removeView)
        screen = null
        window?.close()
        window = null
        back.isEnabled = false
    }

    private fun freshWindow(): WindowId = checkNotNull(WindowId.of(UUID.randomUUID().toString())) {
        "This device made a window name that is no UUID, which Android promises it never does. The window cannot be " +
            "told from the others, so it is not opened."
    }

    /** What no page can see by itself (UI-2110, UI-2114). */
    private fun word(): AppWord {
        val configuration = resources.configuration
        val keys = configuration.keyboard == Configuration.KEYBOARD_QWERTY &&
            configuration.hardKeyboardHidden != Configuration.HARDKEYBOARDHIDDEN_YES
        // Whoever has the on-screen keyboard up types on that one.
        return AppWord(keyboard = keys && !softKeyboard, windows = manyWindows())
    }

    /** A tablet, an unfolded phone or a desktop puts windows side by side; a phone has one. */
    private fun manyWindows(): Boolean = resources.configuration.smallestScreenWidthDp >= 600 || isInMultiWindowMode

    private var night = false

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        window?.tell(word())
        val now = newConfig.uiMode and Configuration.UI_MODE_NIGHT_MASK == Configuration.UI_MODE_NIGHT_YES
        if (now != night && window == null) {
            // Day turned to night or back: a page follows by itself, the address screen is drawn again.
            screen?.let(root::removeView)
            screen = null
            show()
        }
        night = now
    }

    override fun onMultiWindowModeChanged(isInMultiWindowMode: Boolean, newConfig: Configuration) {
        super.onMultiWindowModeChanged(isInMultiWindowMode, newConfig)
        window?.tell(word())
    }

    override fun onResume() {
        super.onResume()
        window?.shown()
    }

    override fun onPause() {
        super.onPause()
        // What signs the person in is written down before the system may end the app.
        android.webkit.CookieManager.getInstance().flush()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        if (intent.action == SignIn.RETURNED) window?.returned(intent.dataString?.let(Url::parse)) else asked(intent)
    }

    override fun onSaveInstanceState(outState: Bundle, outPersistentState: PersistableBundle) {
        super.onSaveInstanceState(outState, outPersistentState)
        outPersistentState.putString(WINDOW, id.text)
        place?.let { outPersistentState.putString(PLACE, it.kept()) }
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        outState.putString(WINDOW, id.text)
        place?.let { outState.putString(PLACE, it.kept()) }
    }

    override fun onDestroy() {
        settings.unregisterOnSharedPreferenceChangeListener(addressChanged)
        // A window that goes for good ends its sign-in; one that Android only puts away for a while does not.
        if (isFinishing) SignIn.ended(this, id)
        closeWindow()
        super.onDestroy()
    }

    // ---- What a window asks of its activity ----

    override fun moved(place: Place) {
        this.place = server?.at(place, id)
    }

    override val openWindow: ((Place) -> Unit)?
        get() = if (manyWindows()) ::openWindowAt else null

    private fun openWindowAt(place: Place) {
        val server = server ?: return
        val another = server.at(place, freshWindow())
        expected += another.window
        startActivity(
            Intent(this, OmfpActivity::class.java)
                // Each window is a document of its own, beside this one where the screen has room.
                .setData(Uri.parse("omfp-window:${another.window.text}"))
                .putExtra(PLACE, another.kept())
                .addFlags(Intent.FLAG_ACTIVITY_NEW_DOCUMENT or Intent.FLAG_ACTIVITY_MULTIPLE_TASK or Intent.FLAG_ACTIVITY_LAUNCH_ADJACENT),
        )
    }

    override fun named(title: String) {
        // The chat's name tells the windows apart where the system lists them.
        setTitle(title.ifEmpty { getString(R.string.app_name) })
        setTaskDescription(
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                android.app.ActivityManager.TaskDescription.Builder().setLabel(getTitle().toString()).build()
            } else {
                @Suppress("DEPRECATION")
                android.app.ActivityManager.TaskDescription(getTitle().toString())
            },
        )
    }

    override fun paint(colour: Int?) {
        val shown = colour ?: TypedValue().also { theme.resolveAttribute(android.R.attr.colorBackground, it, true) }.data
        root.setBackgroundColor(shown)
        // Dark marks on a light page, light ones on a dark page.
        val light = Color.luminance(shown) > 0.5f
        WindowInsetsControllerCompat(getWindow(), root).apply {
            isAppearanceLightStatusBars = light
            isAppearanceLightNavigationBars = light
        }
    }

    override fun canGoBack(can: Boolean) {
        back.isEnabled = can || fullscreen != null
    }

    /** The address is the person's to change where they typed it, not where the build names the server. */
    override val changeAddress: (() -> Unit)?
        get() = if (app?.server != null) null else ::forgetAddress

    private fun forgetAddress() {
        settings.edit().putString(ADDRESS, "").apply()
    }

    override fun rebuild() {
        // The system ended the process that drew the page; omfp resumes where it was.
        Log.i(TAG, "the page's process ended; opening the window again")
        server?.let(::open)
    }

    override fun signIn(url: Url): Boolean {
        val tab = AuthTabIntent.Builder().setEphemeralBrowsingEnabled(true).build()
        SignIn.browser(this)?.let(tab.intent::setPackage)
        SignIn.began(this, id)
        return try {
            tab.launch(signInWindow, Uri.parse(url.text), ServerAddress.RETURN_SCHEME)
            true
        } catch (_: ActivityNotFoundException) {
            SignIn.ended(this, id)
            false
        }
    }

    override fun openExternal(url: Url) {
        try {
            startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url.text)).addCategory(Intent.CATEGORY_BROWSABLE))
        } catch (_: ActivityNotFoundException) {
            Log.w(TAG, "no app on this device opens a ${url.scheme} address")
        }
    }

    override fun chooseFiles(callback: ValueCallback<Array<Uri>>, params: WebChromeClient.FileChooserParams): Boolean {
        files?.onReceiveValue(null)
        files = callback
        return try {
            fileChooser.launch(params.createIntent())
            true
        } catch (_: ActivityNotFoundException) {
            files = null
            false
        }
    }

    override fun withMicrophone(then: (Boolean) -> Unit) {
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) return then(true)
        microphone?.invoke(false)
        microphone = then
        microphonePermission.launch(Manifest.permission.RECORD_AUDIO)
    }

    override fun enterFullscreen(view: View, callback: WebChromeClient.CustomViewCallback) {
        leaveFullscreen()
        fullscreen = view to callback
        (getWindow().decorView as ViewGroup).addView(view, ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
        WindowInsetsControllerCompat(getWindow(), root).apply {
            systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
            hide(WindowInsetsCompat.Type.systemBars())
        }
        back.isEnabled = true
    }

    override fun leaveFullscreen() {
        val (view, callback) = fullscreen ?: return
        fullscreen = null
        (getWindow().decorView as ViewGroup).removeView(view)
        WindowInsetsControllerCompat(getWindow(), root).show(WindowInsetsCompat.Type.systemBars())
        callback.onCustomViewHidden()
        window?.back(probe = true)
    }

    // ---- A hardware keyboard ----

    // AndroidX would rather not have its own handling of keys called from outside; taking a key before the page does
    // needs exactly this method of Android's.
    @SuppressLint("RestrictedApi")
    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        val command = event.isCtrlPressed != event.isMetaPressed && !event.isAltPressed && !event.isShiftPressed
        if (command && event.action == KeyEvent.ACTION_DOWN && event.repeatCount == 0) {
            when (event.keyCode) {
                KeyEvent.KEYCODE_R -> window?.let { it.reload(); return true }
                KeyEvent.KEYCODE_N -> window?.openAnother?.let { it(); return true }
            }
        }
        return super.dispatchKeyEvent(event)
    }

    /** What the system's list of shortcuts shows. */
    override fun onProvideKeyboardShortcuts(data: MutableList<KeyboardShortcutGroup>, menu: Menu?, deviceId: Int) {
        super.onProvideKeyboardShortcuts(data, menu, deviceId)
        val window = window ?: return
        val group = KeyboardShortcutGroup(getString(R.string.shortcuts_group))
        group.addItem(KeyboardShortcutInfo(getString(R.string.shortcut_reload), KeyEvent.KEYCODE_R, KeyEvent.META_CTRL_ON))
        if (window.openAnother != null) {
            group.addItem(KeyboardShortcutInfo(getString(R.string.shortcut_new_window), KeyEvent.KEYCODE_N, KeyEvent.META_CTRL_ON))
        }
        data.add(group)
    }

    private companion object {
        /** The windows this app asked Android to open, until each has opened. */
        val expected = HashSet<WindowId>()

        const val ADDRESS = "address"
        const val CHANGE_ADDRESS = "tech.okashi.omfp.CHANGE_ADDRESS"
        const val PLACE = "tech.okashi.omfp.place"
        const val WINDOW = "tech.okashi.omfp.window"
    }
}

/** What a window of the server asks of the activity that holds it. */
interface WindowHost {
    /** Opens a place in a window of its own; none on a phone. */
    val openWindow: ((Place) -> Unit)?

    fun moved(place: Place)

    fun named(title: String)

    /** The page's colour, or none while there is no page. */
    fun paint(colour: Int?)

    fun canGoBack(can: Boolean)

    /** Asks for the server's address anew; none in an app that was built for one server. */
    val changeAddress: (() -> Unit)?

    fun rebuild()

    /** Opens the system's sign-in window; `false` when the device has no browser. */
    fun signIn(url: Url): Boolean

    fun openExternal(url: Url)

    fun chooseFiles(callback: ValueCallback<Array<Uri>>, params: WebChromeClient.FileChooserParams): Boolean

    fun withMicrophone(then: (Boolean) -> Unit)

    fun enterFullscreen(view: View, callback: WebChromeClient.CustomViewCallback)

    fun leaveFullscreen()
}
