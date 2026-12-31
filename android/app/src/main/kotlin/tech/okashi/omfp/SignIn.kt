package tech.okashi.omfp

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.util.Log
import androidx.browser.customtabs.CustomTabsClient
import tech.okashi.omfp.core.ServerAddress
import tech.okashi.omfp.core.WindowId

/**
 * The sign-in that a window began, for as long as it runs. The system's sign-in window answers its own window alone; a
 * browser without one sends the person back through [ReturnActivity], which any app on the device can call too. So an
 * address that comes that way counts only while a sign-in runs, and once.
 *
 * That a sign-in runs is written down, not just remembered: Android may end the app while the person is in the
 * browser, and the answer must still find it.
 */
internal object SignIn {
    /** The action of the intent that carries the address the sign-in ended on to its window. */
    const val RETURNED = "tech.okashi.omfp.RETURNED"

    /** How long a sign-in may take before an answer to it is no longer taken. */
    private const val PATIENCE_MS = 15 * 60 * 1000L

    private const val WINDOW = "signIn.window"
    private const val SINCE = "signIn.since"

    private fun notes(context: Context) = context.getSharedPreferences("omfp.sign-in", Context.MODE_PRIVATE)

    fun began(context: Context, window: WindowId) {
        notes(context).edit().putString(WINDOW, window.text).putLong(SINCE, System.currentTimeMillis()).apply()
    }

    fun ended(context: Context, window: WindowId) {
        val notes = notes(context)
        if (notes.getString(WINDOW, null) == window.text) notes.edit().clear().apply()
    }

    /** Whether an answer is awaited; asking takes the wait away, so a second answer finds none. */
    fun takeAwaited(context: Context): Boolean {
        val notes = notes(context)
        if (notes.getString(WINDOW, null) == null) return false
        val waited = System.currentTimeMillis() - notes.getLong(SINCE, 0)
        notes.edit().clear().apply()
        return waited in 0..PATIENCE_MS
    }

    /**
     * A browser that has a sign-in window of its own, which keeps the sign-in apart from the browser and answers this
     * app alone: the person's own browser if it has one, else another on the device. `null` when none has.
     */
    fun browser(context: Context): String? {
        val view = Intent(Intent.ACTION_VIEW, Uri.parse("https://example.com/")).addCategory(Intent.CATEGORY_BROWSABLE)
        val own = context.packageManager.resolveActivity(view, 0)?.activityInfo?.packageName
        val custom = Intent("android.support.customtabs.action.CustomTabsService")
        val others = context.packageManager.queryIntentServices(custom, 0).map { it.serviceInfo.packageName }
        return (listOfNotNull(own) + others).distinct().firstOrNull { CustomTabsClient.isAuthTabSupported(context, it) }
    }
}

/**
 * Takes `omfp:///path?query` from a browser that sent the person back by itself, hands it to the window under it and
 * goes away. That window checks that the address names a page of its server (`ServerAddress.page`).
 */
class ReturnActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val returned = intent.data
        if (returned?.scheme != ServerAddress.RETURN_SCHEME) {
            Log.w(TAG, "something that is no end of a sign-in was sent to the app; nothing was opened")
        } else if (!SignIn.takeAwaited(this)) {
            // The address holds a one-time code, so it is not logged.
            Log.w(TAG, "a sign-in was answered while none was running; nothing was opened")
        } else {
            // Closes the browser's page over the window that began the sign-in and gives that window the address.
            startActivity(
                Intent(this, OmfpActivity::class.java)
                    .setAction(SignIn.RETURNED)
                    .setData(returned)
                    .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP),
            )
        }
        finish()
    }
}
