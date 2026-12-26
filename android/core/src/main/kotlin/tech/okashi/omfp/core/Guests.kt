package tech.okashi.omfp.core

/** One native view that draws an embedded page. The rules name it; the app makes it. */
@JvmInline
value class ViewId(val number: Long)

/** Where an embedded page is, and whether it has pages to go back or forward to. */
data class Location(val url: String, val canGoBack: Boolean, val canGoForward: Boolean) {
    /** A page that has not gone anywhere yet is at no address a widget should show. */
    internal val told: Boolean get() = url.isNotEmpty() && url != "about:blank"
}

/** One embedded page and what its widget asked of it. */
@ConsistentCopyVisibility
data class Guest internal constructor(
    val view: ViewId,
    /** The placeholder that shows it; `null` while it is kept or waits to be taken over. */
    val slot: SlotId?,
    val setup: GuestSetup,
    val instanceKey: String?,
    val popup: PopupToken?,
    /** The `data-url` it was last asked for, so that only a change of it loads a page. */
    val requestedUrl: String,
    val shortcuts: List<GuestShortcut> = emptyList(),
    val frame: Frame? = null,
    val shown: Boolean = false,
    /** Something of omfp's page lies over it: a picture stands in for it. */
    val frozen: Boolean = false,
    /** The picture is being taken; the page stays in view until it is there. */
    val capturing: Boolean = false,
    val focused: Boolean = false,
    val held: HeldMessages = HeldMessages.NONE,
    val location: Location? = null,
    /** The last location its placeholder was told. */
    val reported: Location? = null,
)

/** What happened, to which the rules answer. The page's own requests are [HostMessage]s. */
sealed interface GuestEvent {
    /** omfp's page was loaded again: every placeholder is gone. */
    data object HostReloaded : GuestEvent

    data class Navigated(val view: ViewId, val location: Location) : GuestEvent

    data class Loaded(val view: ViewId) : GuestEvent

    /** The page posted to its widget (`window.omfp.post`). */
    data class Said(val view: ViewId, val json: String) : GuestEvent

    data class FocusChanged(val view: ViewId, val focused: Boolean) : GuestEvent

    /** A key of a hardware keyboard went down in the page. */
    data class KeyPressed(
        val view: ViewId, val key: String, val ctrl: Boolean, val alt: Boolean, val shift: Boolean, val meta: Boolean,
    ) : GuestEvent

    /** The page wants a new window: by a link the person tapped, or by its script, which names no address yet. */
    data class WindowAsked(val view: ViewId, val link: Url?) : GuestEvent

    /** The address of a window that was sent back into its opener ([GuestEffect.Redirect]). */
    data class WindowNamed(val view: ViewId, val url: Url) : GuestEvent

    /** The page closed itself, or the system ended it. */
    data class Closed(val view: ViewId) : GuestEvent

    /** The answer to a search or a style sheet. */
    data class Answered(val view: ViewId, val key: Long, val valueJson: String) : GuestEvent

    /** The picture of a covered page; `null` when none could be taken. */
    data class Captured(val view: ViewId, val dataUrl: String?) : GuestEvent

    data class WaitExpired(val view: ViewId) : GuestEvent
}

/** What the app is to do. The rules decide; the app only does. */
sealed interface GuestEffect {
    /** Make the view; [opener] is the page whose script opened it. */
    data class Create(val view: ViewId, val setup: GuestSetup, val opener: ViewId?) : GuestEffect

    data class Destroy(val view: ViewId) : GuestEffect

    data class Move(val view: ViewId, val frame: Frame) : GuestEffect

    data class Show(val view: ViewId) : GuestEffect

    data class Hide(val view: ViewId) : GuestEffect

    data class Load(val view: ViewId, val url: Url) : GuestEffect

    data class Reload(val view: ViewId) : GuestEffect

    data class GoBack(val view: ViewId) : GuestEffect

    data class GoForward(val view: ViewId) : GuestEffect

    data class Focus(val view: ViewId) : GuestEffect

    /** Give the keys back to omfp's page. */
    data class Blur(val view: ViewId) : GuestEffect

    /** Change the scripts and the channel of a kept page and load it again (UI-1723). */
    data class Configure(val view: ViewId, val setup: GuestSetup) : GuestEffect

    data class Deliver(val view: ViewId, val json: String) : GuestEffect

    data class Edit(val view: ViewId, val action: EditAction) : GuestEffect

    data class Find(val view: ViewId, val key: Long, val text: String, val forward: Boolean, val next: Boolean) : GuestEffect

    data class StopFind(val view: ViewId) : GuestEffect

    data class InsertCss(val view: ViewId, val key: Long, val css: String) : GuestEffect

    /** Take the page's picture and answer with [GuestEvent.Captured]. */
    data class Capture(val view: ViewId) : GuestEffect

    /** The page opens a window this view has no room for: name its address with [GuestEvent.WindowNamed]. */
    data class Redirect(val view: ViewId) : GuestEffect

    data class StartWait(val view: ViewId, val seconds: Long) : GuestEffect

    data class CancelWait(val view: ViewId) : GuestEffect

    data class Report(val report: HostReport) : GuestEffect
}

/** What a placeholder of omfp's page is told (`__omfpWebViews`, UI-685 and on). */
sealed interface HostReport {
    val slot: SlotId

    data class Navigated(override val slot: SlotId, val location: Location) : HostReport

    data class Loaded(override val slot: SlotId) : HostReport

    data class Message(override val slot: SlotId, val json: String) : HostReport

    data class Opened(override val slot: SlotId, val url: String, val popup: PopupToken?) : HostReport

    data class Closed(override val slot: SlotId) : HostReport

    data class Focused(override val slot: SlotId, val focused: Boolean) : HostReport

    data class Shortcut(override val slot: SlotId, val id: String) : HostReport

    data class Answered(override val slot: SlotId, val key: Long, val valueJson: String) : HostReport

    data class Freeze(override val slot: SlotId, val dataUrl: String) : HostReport

    data class Thaw(override val slot: SlotId) : HostReport
}

/**
 * The embedded pages of one window (UI-682 to UI-698, UI-1611, UI-1720 to UI-1725): which placeholder shows which
 * page, which pages are kept for a widget that comes back, and which wait to be taken over. A value of this never
 * changes; [step] answers the next one and what the app is to do. No web view is touched here, so every order of events
 * can be tried without a device.
 */
class Guests private constructor(
    val server: ServerAddress,
    /** The pages that a placeholder shows. */
    val bound: Map<SlotId, Guest>,
    /** The pages whose placeholder went away, by their `instanceKey`, until they are shown again or their wait ends. */
    val kept: Map<String, Guest>,
    /** The windows that pages opened, until a widget takes them over or their wait ends. */
    val waiting: Map<PopupToken, Guest>,
    /** The placeholders that were told their page closed: they get no other. */
    val closed: Set<SlotId>,
    private val nextView: Long,
) {
    class Step(val guests: Guests, val effects: List<GuestEffect>)

    /** Every page there is, shown or not. */
    val all: List<Guest> get() = bound.values + kept.values + waiting.values

    fun step(event: GuestEvent): Step {
        val work = Work(this)
        work.handle(event)
        return Step(
            Guests(server, work.bound.toMap(), work.kept.toMap(), work.waiting.toMap(), work.closed.toSet(), work.nextView),
            work.effects.toList(),
        )
    }

    /** The tables of one step while it is worked out; nobody else sees them. */
    private class Work(from: Guests) {
        val server = from.server
        val bound = LinkedHashMap(from.bound)
        val kept = LinkedHashMap(from.kept)
        val waiting = LinkedHashMap(from.waiting)
        val closed = LinkedHashSet(from.closed)
        var nextView = from.nextView
        val effects = ArrayList<GuestEffect>()

        private fun tell(report: HostReport) {
            effects += GuestEffect.Report(report)
        }

        /** Whether a view may be sent to [url]. An empty page is no place to send one to. */
        private fun loadable(url: Url): Boolean = url.text != "about:blank" && server.allowsGuest(url)

        private fun allows(text: String): Url? = Url.parse(text)?.takeIf(::loadable)

        /** Puts the page with this view back where it was found, changed. */
        private fun change(view: ViewId, change: (Guest) -> Guest): Guest? {
            bound.entries.firstOrNull { it.value.view == view }?.let { return change(it.value).also { changed -> it.setValue(changed) } }
            kept.entries.firstOrNull { it.value.view == view }?.let { return change(it.value).also { changed -> it.setValue(changed) } }
            waiting.entries.firstOrNull { it.value.view == view }?.let { return change(it.value).also { changed -> it.setValue(changed) } }
            return null
        }

        fun handle(event: GuestEvent) {
            when (event) {
                is HostMessage.Sync -> sync(event.slots)
                is HostMessage.Command -> bound[event.slot]?.let { command(it, event.command) }
                is HostMessage.Post -> bound[event.slot]?.takeIf { it.setup.channel && withinMessageLimit(event.json) }
                    ?.let { effects += GuestEffect.Deliver(it.view, event.json) }
                is HostMessage.Edit -> bound[event.slot]?.let { effects += GuestEffect.Edit(it.view, event.action) }
                is HostMessage.Find -> bound[event.slot]
                    ?.let { effects += GuestEffect.Find(it.view, event.key, event.text, event.forward, event.next) }
                    ?: tell(HostReport.Answered(event.slot, event.key, "null"))
                is HostMessage.StopFind -> bound[event.slot]?.let { effects += GuestEffect.StopFind(it.view) }
                is HostMessage.InsertCss -> bound[event.slot]
                    ?.let { effects += GuestEffect.InsertCss(it.view, event.key, event.css) }
                    ?: tell(HostReport.Answered(event.slot, event.key, "null"))
                is HostMessage.Close -> bound.remove(event.slot)?.let { close(it) }
                GuestEvent.HostReloaded -> {
                    for (id in bound.keys.toList()) detach(id)
                    closed.clear()
                }
                is GuestEvent.Navigated -> change(event.view) { it.copy(location = event.location) }?.let(::locate)
                is GuestEvent.Loaded -> bound.values.firstOrNull { it.view == event.view }
                    ?.takeIf { it.location?.told == true }?.let { tell(HostReport.Loaded(it.slot!!)) }
                is GuestEvent.Said -> said(event)
                is GuestEvent.FocusChanged -> change(event.view) { it.copy(focused = event.focused) }
                    ?.slot?.let { tell(HostReport.Focused(it, event.focused)) }
                is GuestEvent.KeyPressed -> bound.values.firstOrNull { it.view == event.view }
                    ?.takeIf { it.shown && !it.frozen }?.let { guest ->
                        GuestShortcut.match(guest.shortcuts, event.key, event.ctrl, event.alt, event.shift, event.meta)
                            ?.let { tell(HostReport.Shortcut(guest.slot!!, it)) }
                    }
                is GuestEvent.WindowAsked -> bound.values.firstOrNull { it.view == event.view }?.let { window(it, event.link) }
                is GuestEvent.WindowNamed -> all().firstOrNull { it.view == event.view }
                    ?.let { if (loadable(event.url)) effects += GuestEffect.Load(it.view, event.url) }
                is GuestEvent.Closed -> gone(event.view)
                is GuestEvent.Answered -> bound.values.firstOrNull { it.view == event.view }
                    ?.let { tell(HostReport.Answered(it.slot!!, event.key, event.valueJson)) }
                is GuestEvent.Captured -> captured(event)
                is GuestEvent.WaitExpired -> expired(event.view)
            }
        }

        private fun all(): List<Guest> = bound.values + kept.values + waiting.values

        private fun sync(slots: List<Slot>) {
            val present = slots.mapTo(HashSet()) { it.id }
            closed.retainAll(present)
            for (slot in slots) {
                if (slot.id in closed) continue
                var guest = bound[slot.id]
                if (guest != null) {
                    val unkeyed = slot.instanceKey == null && (guest.setup != slot.setup || guest.popup != slot.popup)
                    if (guest.instanceKey != slot.instanceKey || unkeyed) {
                        detach(slot.id)
                        guest = null
                    }
                }
                if (guest == null) guest = acquire(slot) ?: continue
                if (guest.setup != slot.setup) {
                    // A kept page takes the new scripts and starts again (UI-1723); a window taken over keeps those
                    // it was opened with.
                    if (guest.instanceKey != null) effects += GuestEffect.Configure(guest.view, slot.setup)
                    guest = guest.copy(setup = slot.setup)
                }
                guest = guest.copy(shortcuts = slot.shortcuts)
                if (slot.url != guest.requestedUrl) {
                    // Only the widget changing `data-url` loads a page, not the page going somewhere by itself.
                    guest = guest.copy(requestedUrl = slot.url)
                    val url = allows(slot.url)
                    if (url != null && guest.location?.url != slot.url) effects += GuestEffect.Load(guest.view, url)
                }
                bound[slot.id] = place(guest, slot)
            }
            for (id in bound.keys.toList()) if (id !in present) detach(id)
        }

        private fun acquire(slot: Slot): Guest? {
            slot.instanceKey?.let(kept::remove)?.let { again ->
                effects += GuestEffect.CancelWait(again.view)
                return bind(again.copy(requestedUrl = slot.url), slot.id)
            }
            if (slot.popup != null) {
                waiting.remove(slot.popup)?.let { window ->
                    effects += GuestEffect.CancelWait(window.view)
                    return bind(window.copy(instanceKey = slot.instanceKey, requestedUrl = slot.url, setup = slot.setup), slot.id)
                }
                if (slot.url == "about:blank") {
                    // The window it was to take over is gone.
                    tell(HostReport.Closed(slot.id))
                    closed += slot.id
                    return null
                }
            }
            val view = ViewId(nextView++)
            effects += GuestEffect.Create(view, slot.setup, opener = null)
            allows(slot.url)?.let { effects += GuestEffect.Load(view, it) }
            return Guest(view, slot.id, slot.setup, slot.instanceKey, slot.popup, slot.url)
        }

        /** A page that lived without a placeholder gets one: the placeholder hears what it missed. */
        private fun bind(guest: Guest, slot: SlotId): Guest {
            for (json in guest.held.messages) tell(HostReport.Message(slot, json))
            guest.location?.takeIf { it.told }?.let { tell(HostReport.Navigated(slot, it)) }
            return guest.copy(slot = slot, held = HeldMessages.NONE, reported = guest.location?.takeIf { it.told })
        }

        private fun detach(id: SlotId) {
            val guest = bound.remove(id) ?: return
            if (guest.focused) effects += GuestEffect.Blur(guest.view)
            if (guest.shown) effects += GuestEffect.Hide(guest.view)
            if (guest.frozen) tell(HostReport.Thaw(id))
            if (guest.instanceKey == null) {
                effects += GuestEffect.Destroy(guest.view)
                return
            }
            // Kept for a while, so that changing the view or the tab and coming back finds the page as it was.
            val alone = guest.copy(slot = null, frame = null, shown = false, frozen = false, capturing = false, focused = false, reported = null)
            kept.put(guest.instanceKey, alone)?.let { older ->
                effects += GuestEffect.CancelWait(older.view)
                effects += GuestEffect.Destroy(older.view)
            }
            effects += GuestEffect.StartWait(guest.view, GuestLimits.WAIT_SECONDS)
        }

        private fun place(guest: Guest, slot: Slot): Guest {
            var now = guest
            if (!slot.visible) {
                if (now.focused) effects += GuestEffect.Blur(now.view)
                if (now.shown) effects += GuestEffect.Hide(now.view)
                if (now.frozen) tell(HostReport.Thaw(slot.id))
                return now.copy(shown = false, frozen = false, capturing = false, focused = false)
            }
            if (now.frame != slot.frame) {
                effects += GuestEffect.Move(now.view, slot.frame)
                now = now.copy(frame = slot.frame)
            }
            if (slot.covered) {
                if (now.focused) {
                    effects += GuestEffect.Blur(now.view)
                    now = now.copy(focused = false)
                }
                if (!now.frozen) {
                    // The page stays in view until its picture is there; one that was not in view has none.
                    if (now.shown) effects += GuestEffect.Capture(now.view)
                    now = now.copy(frozen = true, capturing = now.shown)
                }
                return now
            }
            if (!now.shown) effects += GuestEffect.Show(now.view)
            if (now.frozen) tell(HostReport.Thaw(slot.id))
            return now.copy(shown = true, frozen = false, capturing = false)
        }

        private fun captured(event: GuestEvent.Captured) {
            val guest = bound.values.firstOrNull { it.view == event.view }?.takeIf { it.frozen && it.capturing } ?: return
            event.dataUrl?.let { tell(HostReport.Freeze(guest.slot!!, it)) }
            effects += GuestEffect.Hide(guest.view)
            bound[guest.slot!!] = guest.copy(shown = false, capturing = false)
        }

        private fun command(guest: Guest, command: GuestCommand) {
            when (command) {
                GuestCommand.Reload -> effects += GuestEffect.Reload(guest.view)
                GuestCommand.Back -> effects += GuestEffect.GoBack(guest.view)
                GuestCommand.Forward -> effects += GuestEffect.GoForward(guest.view)
                GuestCommand.Focus -> if (guest.shown && !guest.frozen) effects += GuestEffect.Focus(guest.view)
                GuestCommand.Blur -> if (guest.focused) effects += GuestEffect.Blur(guest.view)
            }
        }

        private fun locate(guest: Guest) {
            val slot = guest.slot ?: return
            val location = guest.location?.takeIf { it.told && it != guest.reported } ?: return
            tell(HostReport.Navigated(slot, location))
            bound[slot] = guest.copy(reported = location)
        }

        private fun said(event: GuestEvent.Said) {
            if (!withinMessageLimit(event.json)) return
            val guest = all().firstOrNull { it.view == event.view }?.takeIf { it.setup.channel } ?: return
            if (guest.slot != null) {
                tell(HostReport.Message(guest.slot, event.json))
            } else {
                // What does not fit any more is dropped: a page nobody shows must not fill the memory.
                guest.held.hold(event.json, boundedCount = guest.instanceKey != null)
                    ?.let { held -> change(guest.view) { it.copy(held = held) } }
            }
        }

        private fun window(opener: Guest, link: Url?) {
            val slot = opener.slot ?: return
            if (!opener.setup.windows) {
                // No widget would take a window over: what it shows comes into the page that opened it.
                if (link == null) {
                    effects += GuestEffect.Redirect(opener.view)
                } else if (loadable(link)) {
                    effects += GuestEffect.Load(opener.view, link)
                }
                return
            }
            if (link != null) {
                if (loadable(link)) tell(HostReport.Opened(slot, link.text, popup = null))
                return
            }
            if (waiting.size >= MAX_WAITING) return
            val view = ViewId(nextView++)
            val token = PopupToken("window-${view.number}")
            waiting[token] = Guest(view, slot = null, opener.setup, instanceKey = null, token, requestedUrl = "about:blank")
            effects += GuestEffect.Create(view, opener.setup, opener = opener.view)
            effects += GuestEffect.StartWait(view, GuestLimits.WAIT_SECONDS)
            tell(HostReport.Opened(slot, "about:blank", token))
        }

        private fun close(guest: Guest) {
            if (guest.focused) effects += GuestEffect.Blur(guest.view)
            effects += GuestEffect.Destroy(guest.view)
            guest.slot?.let {
                tell(HostReport.Closed(it))
                closed += it
            }
        }

        private fun gone(view: ViewId) {
            bound.entries.firstOrNull { it.value.view == view }?.let {
                bound.remove(it.key)
                return close(it.value)
            }
            expired(view)
        }

        private fun expired(view: ViewId) {
            val guest = kept.entries.firstOrNull { it.value.view == view }?.also { kept.remove(it.key) }?.value
                ?: waiting.entries.firstOrNull { it.value.view == view }?.also { waiting.remove(it.key) }?.value
                ?: return
            effects += GuestEffect.CancelWait(guest.view)
            effects += GuestEffect.Destroy(guest.view)
        }
    }

    companion object {
        /** How many windows may wait to be taken over; a page that opens more gets none. */
        const val MAX_WAITING = 8

        fun none(server: ServerAddress): Guests = Guests(server, emptyMap(), emptyMap(), emptyMap(), emptySet(), nextView = 1)
    }
}
