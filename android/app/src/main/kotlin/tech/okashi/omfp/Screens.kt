package tech.okashi.omfp

import android.content.Context
import android.graphics.Color
import android.graphics.Typeface
import android.text.Editable
import android.text.InputType
import android.text.TextWatcher
import android.util.TypedValue
import android.view.Gravity
import android.view.KeyEvent
import android.view.View
import android.view.ViewGroup
import android.view.inputmethod.EditorInfo
import android.widget.Button
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import tech.okashi.omfp.core.ServerAddress

private fun Context.dp(value: Int): Int = (value * resources.displayMetrics.density).toInt()

private fun Context.text(size: Float, bold: Boolean = false): TextView = TextView(this).apply {
    setTextSize(TypedValue.COMPLEX_UNIT_SP, size)
    if (bold) setTypeface(typeface, Typeface.BOLD)
}

/** A column in the middle of the screen, no wider than a phone, as a tablet shows a form. */
private fun Context.column(vararg rows: View): View {
    val column = LinearLayout(this).apply {
        orientation = LinearLayout.VERTICAL
        setPadding(dp(24), dp(24), dp(24), dp(24))
    }
    for (row in rows) {
        column.addView(row, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply { bottomMargin = dp(16) })
    }
    return FrameLayout(this).apply {
        addView(column, FrameLayout.LayoutParams(minOf(dp(480), resources.displayMetrics.widthPixels), ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.CENTER))
    }
}

/** Asks for the address of the person's omfp and says what is wrong with one that cannot be it. */
internal fun addressScreen(context: Context, choose: (ServerAddress) -> Unit): View {
    val field = EditText(context).apply {
        id = R.id.address
        setHint(R.string.address_hint)
        inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI or InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS
        imeOptions = EditorInfo.IME_ACTION_GO
        isSingleLine = true
        // A server's address is nothing a password manager should offer to fill in.
        importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO
    }
    val note = context.text(14f).apply {
        id = R.id.problem
        setText(R.string.address_note)
    }
    val plain = note.textColors
    fun connect() {
        when (val typed = ServerAddress.typed(field.text.toString())) {
            is ServerAddress.Typed.Address -> choose(typed.server)
            is ServerAddress.Typed.Refused -> {
                note.setTextColor(Color.rgb(0xD3, 0x2F, 0x2F))
                note.setText(
                    when (typed.problem) {
                        ServerAddress.Problem.Empty -> R.string.address_empty
                        ServerAddress.Problem.NotAnAddress -> R.string.address_not_an_address
                        ServerAddress.Problem.NotSecure -> R.string.address_not_secure
                        ServerAddress.Problem.HoldsCredentials -> R.string.address_holds_credentials
                    },
                )
            }
        }
    }
    field.setOnEditorActionListener { _, action, event ->
        // The keyboard's Go, or Enter on a hardware keyboard.
        val enter = action == EditorInfo.IME_NULL && event?.action == KeyEvent.ACTION_DOWN && event.keyCode == KeyEvent.KEYCODE_ENTER
        (action == EditorInfo.IME_ACTION_GO || enter).also { if (it) connect() }
    }
    field.addTextChangedListener(object : TextWatcher {
        override fun beforeTextChanged(text: CharSequence?, start: Int, count: Int, after: Int) = Unit

        override fun onTextChanged(text: CharSequence?, start: Int, before: Int, count: Int) = Unit

        override fun afterTextChanged(text: Editable?) {
            // What was wrong with the address before says nothing about the one being typed.
            note.setTextColor(plain)
            note.setText(R.string.address_note)
        }
    })
    val button = Button(context).apply {
        id = R.id.connect
        setText(R.string.address_connect)
        setOnClickListener { connect() }
    }
    val title = context.text(28f, bold = true).apply { setText(R.string.app_name) }
    val label = context.text(14f, bold = true).apply { setText(R.string.address_title) }
    field.post { field.requestFocus() }
    return context.column(title, label, field, note, button)
}

/**
 * Says that this build was made for a view it cannot name, in place of opening anything else: what is wrong with its
 * description, that nothing was opened, and who can mend it.
 */
internal fun misbuiltScreen(context: Context, explanation: String): View {
    val title = context.text(22f, bold = true).apply { setText(R.string.misbuilt_title) }
    val detail = context.text(15f).apply { text = context.getString(R.string.misbuilt_detail, explanation) }
    return context.column(title, detail)
}

/** What went wrong with a window, what it means for the person's work, and what they can do. */
internal class Problem(val kind: Kind, val title: String, val detail: String, val action: String) {
    enum class Kind { Unreachable, SignedOut, Outdated }
}

/** Shows a [Problem] over the page. An app that was built for one server offers no other address. */
internal class ProblemPanel(context: Context, recover: () -> Unit, changeAddress: (() -> Unit)?) {
    private val title = context.text(22f, bold = true).apply { gravity = Gravity.CENTER }
    private val detail = context.text(15f).apply { gravity = Gravity.CENTER }
    private val action = Button(context).apply {
        id = R.id.recover
        setOnClickListener { recover() }
    }
    private val change = Button(context, null, android.R.attr.borderlessButtonStyle).apply {
        setText(R.string.change_address)
        setOnClickListener { changeAddress?.invoke() }
        visibility = if (changeAddress == null) View.GONE else View.VISIBLE
    }
    val view: View = context.column(title, detail, action, change).apply {
        // Over the page and whatever it shows, and nothing under it takes a tap.
        isClickable = true
        visibility = View.GONE
        val surface = TypedValue()
        context.theme.resolveAttribute(android.R.attr.colorBackground, surface, true)
        setBackgroundColor(surface.data)
    }

    fun show(problem: Problem?) {
        view.visibility = if (problem == null) View.GONE else View.VISIBLE
        if (problem == null) return
        title.text = problem.title
        detail.text = problem.detail
        action.text = problem.action
    }
}
