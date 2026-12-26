package tech.okashi.omfp.core

import kotlin.random.Random
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlin.test.fail

/**
 * The embedded pages of a window, driven without a device: first the journeys a person makes, then thousands of
 * made-up histories checked against a plain account of which views exist (UI-682 to UI-698, UI-1720 to UI-1725).
 */
class GuestsTest {
    private val server = server("https://omfp.example.com")
    private val channel = GuestSetup(listOf("hello()"), channel = true, windows = true)
    private val box = Frame(0.0, 40.0, 300.0, 400.0)

    private fun slot(
        id: String, url: String = "https://site.example/", setup: GuestSetup = channel, key: String? = null,
        popup: String? = null, visible: Boolean = true, covered: Boolean = false, frame: Frame = box,
    ) = Slot(SlotId(id), url, setup, popup?.let(::PopupToken), key, emptyList(), frame, visible, covered)

    private fun sync(vararg slots: Slot) = HostMessage.Sync(slots.toList(), dropped = 0)

    /** Runs events in order and gives the last state with everything the app was told to do. */
    private fun run(vararg events: GuestEvent, from: Guests = Guests.none(server)): Pair<Guests, List<GuestEffect>> {
        var guests = from
        val effects = ArrayList<GuestEffect>()
        for (event in events) {
            val step = guests.step(event)
            guests = step.guests
            effects += step.effects
        }
        return guests to effects
    }

    private fun reports(effects: List<GuestEffect>) = effects.filterIsInstance<GuestEffect.Report>().map { it.report }

    // spec: UI-682, UI-684
    @Test fun aPlaceholderGetsAPageThatIsShownWhereItIs() {
        val (guests, effects) = run(sync(slot("a")))
        val view = guests.bound.getValue(SlotId("a")).view
        assertEquals(
            listOf(
                GuestEffect.Create(view, channel, opener = null), GuestEffect.Load(view, url("https://site.example/")),
                GuestEffect.Move(view, box), GuestEffect.Show(view),
            ),
            effects,
        )
        // The same word again asks for nothing.
        assertEquals(emptyList(), guests.step(sync(slot("a"))).effects)
    }

    // spec: UI-671, UI-682
    @Test fun aPageOfTheServerItselfIsNeverLoaded() {
        for (refused in listOf("https://omfp.example.com/", "https://x@omfp.example.com/", "file:///etc/passwd", "not a url")) {
            val (_, effects) = run(sync(slot("a", url = refused)))
            assertTrue(effects.none { it is GuestEffect.Load }, refused)
        }
        val (guests, _) = run(sync(slot("a")))
        val view = guests.bound.getValue(SlotId("a")).view
        assertEquals(emptyList(), guests.step(GuestEvent.WindowNamed(view, url("https://omfp.example.com/"))).effects)
    }

    // spec: UI-685
    @Test fun aWidgetHearsWhereItsPageWentOnce() {
        val (guests, _) = run(sync(slot("a")))
        val view = guests.bound.getValue(SlotId("a")).view
        val there = Location("https://site.example/next", canGoBack = true, canGoForward = false)
        val (after, effects) = run(
            GuestEvent.Navigated(view, Location("about:blank", canGoBack = false, canGoForward = false)),
            GuestEvent.Navigated(view, there), GuestEvent.Navigated(view, there), GuestEvent.Loaded(view), from = guests,
        )
        assertEquals(listOf(HostReport.Navigated(SlotId("a"), there), HostReport.Loaded(SlotId("a"))), reports(effects))
        // The page went there by itself: the widget writing that address into `data-url` loads nothing.
        assertEquals(emptyList(), after.step(sync(slot("a", url = there.url))).effects)
        // Another address does.
        assertEquals(
            listOf(GuestEffect.Load(view, url("https://other.example/"))),
            after.step(sync(slot("a", url = "https://other.example/"))).effects,
        )
    }

    // spec: UI-687
    @Test fun messagesPassOnlyWhereTheWidgetAskedForThem() {
        val quiet = GuestSetup(emptyList(), channel = false, windows = false)
        val (guests, _) = run(sync(slot("a"), slot("q", setup = quiet)))
        val loud = guests.bound.getValue(SlotId("a")).view
        val mute = guests.bound.getValue(SlotId("q")).view
        val (_, effects) = run(
            GuestEvent.Said(loud, """{"n":1}"""), GuestEvent.Said(mute, """{"n":2}"""),
            HostMessage.Post(SlotId("a"), """{"n":3}"""), HostMessage.Post(SlotId("q"), """{"n":4}"""),
            GuestEvent.Said(loud, "x".repeat(GuestLimits.MAX_MESSAGE_BYTES + 1)), from = guests,
        )
        assertEquals(
            listOf(GuestEffect.Report(HostReport.Message(SlotId("a"), """{"n":1}""")), GuestEffect.Deliver(loud, """{"n":3}""")),
            effects,
        )
    }

    // spec: UI-1720, UI-1723, UI-1724
    @Test fun aKeptPageComesBackAsItWasAndTellsWhatItSaidMeanwhile() {
        val (shown, _) = run(sync(slot("a", key = "tab-1")))
        val view = shown.bound.getValue(SlotId("a")).view
        val there = Location("https://site.example/deep", canGoBack = true, canGoForward = false)
        val (away, leaving) = run(GuestEvent.Navigated(view, there), sync(), GuestEvent.Said(view, """{"late":1}"""), from = shown)
        assertEquals(
            listOf(GuestEffect.Hide(view), GuestEffect.StartWait(view, GuestLimits.WAIT_SECONDS)),
            leaving.filterNot { it is GuestEffect.Report },
        )
        // Another placeholder with the key takes the same page: nothing is made or loaded.
        val (back, returning) = run(sync(slot("b", url = "https://elsewhere.example/", key = "tab-1")), from = away)
        assertEquals(view, back.bound.getValue(SlotId("b")).view)
        assertEquals(
            listOf(
                GuestEffect.CancelWait(view), GuestEffect.Report(HostReport.Message(SlotId("b"), """{"late":1}""")),
                GuestEffect.Report(HostReport.Navigated(SlotId("b"), there)), GuestEffect.Move(view, box), GuestEffect.Show(view),
            ),
            returning,
        )
        // Left alone for too long, it is closed.
        val (gone, ending) = run(GuestEvent.WaitExpired(view), from = away)
        assertEquals(listOf(GuestEffect.CancelWait(view), GuestEffect.Destroy(view)), ending)
        assertTrue(gone.all.isEmpty())
    }

    // spec: UI-1723
    @Test fun aKeptPageTakesNewScriptsAndStartsAgain() {
        val (guests, _) = run(sync(slot("a", key = "k")))
        val view = guests.bound.getValue(SlotId("a")).view
        val other = GuestSetup(listOf("other()"), channel = true, windows = true)
        assertEquals(listOf(GuestEffect.Configure(view, other)), guests.step(sync(slot("a", key = "k", setup = other))).effects)
        // A page without a key is made anew.
        val (plain, _) = run(sync(slot("a")))
        val first = plain.bound.getValue(SlotId("a")).view
        val (again, effects) = run(sync(slot("a", setup = other)), from = plain)
        assertTrue(GuestEffect.Destroy(first) in effects)
        assertTrue(again.bound.getValue(SlotId("a")).view != first)
    }

    // spec: UI-696, UI-698
    @Test fun aWindowOpenedByAScriptWaitsToBeTakenOver() {
        val (guests, _) = run(sync(slot("a")))
        val opener = guests.bound.getValue(SlotId("a")).view
        val (asked, effects) = run(GuestEvent.WindowAsked(opener, link = null), from = guests)
        val (token, window) = asked.waiting.entries.single()
        assertEquals(
            listOf(
                GuestEffect.Create(window.view, channel, opener), GuestEffect.StartWait(window.view, GuestLimits.WAIT_SECONDS),
                GuestEffect.Report(HostReport.Opened(SlotId("a"), "about:blank", token)),
            ),
            effects,
        )
        val (said, _) = run(GuestEvent.Said(window.view, """{"early":true}"""), from = asked)
        val (taken, taking) = run(sync(slot("a"), slot("b", url = "about:blank", popup = token.text)), from = said)
        assertEquals(window.view, taken.bound.getValue(SlotId("b")).view)
        assertTrue(taking.none { it is GuestEffect.Create || it is GuestEffect.Load })
        assertEquals(listOf(HostReport.Message(SlotId("b"), """{"early":true}""")), reports(taking))
        // Nobody took it: it closes, and a placeholder that asks for it later is told so, once.
        val (lost, _) = run(GuestEvent.WaitExpired(window.view), from = asked)
        val (late, telling) = run(sync(slot("a"), slot("b", url = "about:blank", popup = token.text)), from = lost)
        assertEquals(listOf(HostReport.Closed(SlotId("b"))), reports(telling))
        assertEquals(emptyList(), late.step(sync(slot("a"), slot("b", url = "about:blank", popup = token.text, frame = Frame(1.0, 1.0, 1.0, 1.0)))).effects)
    }

    // spec: UI-696
    @Test fun aTappedLinkToANewWindowIsTheWidgetsToOpen() {
        val (guests, _) = run(sync(slot("a")))
        val view = guests.bound.getValue(SlotId("a")).view
        val link = url("https://github.com/cognivore")
        assertEquals(
            listOf(GuestEffect.Report(HostReport.Opened(SlotId("a"), link.text, popup = null))),
            guests.step(GuestEvent.WindowAsked(view, link)).effects,
        )
        assertEquals(emptyList(), guests.step(GuestEvent.WindowAsked(view, url("https://omfp.example.com/"))).effects)
        // A widget that takes no windows gets the page in place.
        val alone = GuestSetup(emptyList(), channel = false, windows = false)
        val (single, _) = run(sync(slot("a", setup = alone)))
        val only = single.bound.getValue(SlotId("a")).view
        assertEquals(listOf(GuestEffect.Load(only, link)), single.step(GuestEvent.WindowAsked(only, link)).effects)
        assertEquals(listOf(GuestEffect.Redirect(only)), single.step(GuestEvent.WindowAsked(only, link = null)).effects)
        assertEquals(listOf(GuestEffect.Load(only, link)), single.step(GuestEvent.WindowNamed(only, link)).effects)
    }

    // spec: UI-698
    @Test fun aPageCannotOpenWindowsWithoutEnd() {
        var (guests, _) = run(sync(slot("a")))
        val view = guests.bound.getValue(SlotId("a")).view
        repeat(Guests.MAX_WAITING + 5) { guests = guests.step(GuestEvent.WindowAsked(view, link = null)).guests }
        assertEquals(Guests.MAX_WAITING, guests.waiting.size)
    }

    // spec: UI-688, UI-1611
    @Test fun aCoveredPageGivesWayToAPictureOfItself() {
        val keys = listOf(GuestShortcut("address", "l", ctrl = true))
        fun keyed(covered: Boolean, visible: Boolean = true) =
            Slot(SlotId("a"), "https://site.example/", channel, null, null, keys, box, visible, covered)
        val (guests, _) = run(HostMessage.Sync(listOf(keyed(covered = false)), 0))
        val view = guests.bound.getValue(SlotId("a")).view
        val press = GuestEvent.KeyPressed(view, "L", ctrl = true, alt = false, shift = false, meta = false)
        assertEquals(listOf(HostReport.Shortcut(SlotId("a"), "address")), reports(guests.step(press).effects))
        val (focused, _) = run(GuestEvent.FocusChanged(view, focused = true), from = guests)
        val (covered, covering) = run(HostMessage.Sync(listOf(keyed(covered = true)), 0), from = focused)
        assertEquals(listOf(GuestEffect.Blur(view), GuestEffect.Capture(view)), covering)
        // Under the cover it takes no keys, and no focus.
        assertEquals(emptyList(), covered.step(press).effects)
        assertEquals(emptyList(), covered.step(HostMessage.Command(SlotId("a"), GuestCommand.Focus)).effects)
        val (frozen, freezing) = run(GuestEvent.Captured(view, "data:image/jpeg;base64,AA=="), from = covered)
        assertEquals(
            listOf(GuestEffect.Report(HostReport.Freeze(SlotId("a"), "data:image/jpeg;base64,AA==")), GuestEffect.Hide(view)),
            freezing,
        )
        assertEquals(
            listOf(GuestEffect.Show(view), GuestEffect.Report(HostReport.Thaw(SlotId("a")))),
            frozen.step(HostMessage.Sync(listOf(keyed(covered = false)), 0)).effects,
        )
        // Uncovered before the picture came: the picture is not used.
        val (early, _) = run(HostMessage.Sync(listOf(keyed(covered = false)), 0), from = covered)
        assertEquals(emptyList(), early.step(GuestEvent.Captured(view, "data:image/jpeg;base64,AA==")).effects)
    }

    // spec: UI-1724
    @Test fun aPageThatClosesTellsItsPlaceholderWhichGetsNoOther() {
        val (guests, _) = run(sync(slot("a")))
        val view = guests.bound.getValue(SlotId("a")).view
        val (closed, effects) = run(GuestEvent.Closed(view), from = guests)
        assertEquals(listOf(GuestEffect.Destroy(view), GuestEffect.Report(HostReport.Closed(SlotId("a")))), effects)
        assertEquals(emptyList(), closed.step(sync(slot("a", frame = Frame(0.0, 0.0, 10.0, 10.0)))).effects)
        // The widget closing it does the same; once the placeholder is gone its name is free again.
        val (asked, asking) = run(HostMessage.Close(SlotId("a")), from = guests)
        assertEquals(listOf(GuestEffect.Destroy(view), GuestEffect.Report(HostReport.Closed(SlotId("a")))), asking)
        val (fresh, _) = run(sync(), sync(slot("a")), from = asked)
        assertTrue(fresh.bound.getValue(SlotId("a")).view != view)
    }

    // spec: UI-685
    @Test fun questionsToAPageThatIsNotThereAreAnsweredAtOnce() {
        val nobody = Guests.none(server)
        assertEquals(
            listOf(GuestEffect.Report(HostReport.Answered(SlotId("x"), 4, "null"))),
            nobody.step(HostMessage.Find(SlotId("x"), 4, "needle", forward = true, next = false)).effects,
        )
        assertEquals(
            listOf(GuestEffect.Report(HostReport.Answered(SlotId("x"), 5, "null"))),
            nobody.step(HostMessage.InsertCss(SlotId("x"), 5, "a{}")).effects,
        )
        assertEquals(emptyList(), nobody.step(HostMessage.Command(SlotId("x"), GuestCommand.Reload)).effects)
        assertNull(nobody.step(GuestEvent.Closed(ViewId(99))).effects.firstOrNull())
    }

    // spec: UI-682
    @Test fun aReloadOfOmfpEndsThePagesWithoutAKey() {
        val (guests, _) = run(sync(slot("a"), slot("b", key = "k")))
        val plain = guests.bound.getValue(SlotId("a")).view
        val keyed = guests.bound.getValue(SlotId("b")).view
        val (after, effects) = run(GuestEvent.HostReloaded, from = guests)
        assertTrue(GuestEffect.Destroy(plain) in effects)
        assertTrue(GuestEffect.StartWait(keyed, GuestLimits.WAIT_SECONDS) in effects)
        assertEquals(listOf(keyed), after.all.map { it.view })
    }

    // ---- Made-up histories against a plain account ----

    private val slots = listOf("a", "b", "c")
    private val urls = listOf(
        "https://site.example/", "https://other.example/x", "about:blank", "https://omfp.example.com/", "nonsense",
    )
    private val setups = listOf(channel, GuestSetup(emptyList(), channel = false, windows = false), GuestSetup(listOf("s()"), channel = true, windows = false))
    private val keys = listOf(null, null, "k1", "k2")

    private fun Random.pick(live: List<ViewId>): ViewId = if (live.isEmpty() || nextInt(8) == 0) ViewId(nextLong(1, 40)) else live.random(this)

    private fun Random.event(guests: Guests): GuestEvent {
        val live = guests.all.map { it.view }
        val tokens = guests.waiting.keys.map { it.text } + listOf(null, null, "window-99")
        return when (nextInt(16)) {
            0, 1, 2, 3 -> sync(
                *slots.filter { nextInt(3) > 0 }.map {
                    slot(
                        it, url = urls.random(this), setup = setups.random(this), key = keys.random(this),
                        popup = tokens.random(this), visible = nextInt(4) > 0, covered = nextInt(4) == 0,
                        frame = Frame(0.0, 0.0, nextInt(1, 3) * 100.0, 100.0),
                    )
                }.toTypedArray(),
            )
            4 -> GuestEvent.Navigated(pick(live), Location(urls.random(this), nextBoolean(), nextBoolean()))
            5 -> GuestEvent.Said(pick(live), """{"n":${nextInt(3)}}""")
            6 -> GuestEvent.WindowAsked(pick(live), if (nextBoolean()) null else url(urls.filter { it != "nonsense" }.random(this)))
            7 -> GuestEvent.Closed(pick(live))
            8 -> GuestEvent.WaitExpired(pick(live))
            9 -> GuestEvent.Captured(pick(live), if (nextBoolean()) "data:image/jpeg;base64,AA==" else null)
            10 -> GuestEvent.FocusChanged(pick(live), nextBoolean())
            11 -> HostMessage.Close(SlotId(slots.random(this)))
            12 -> HostMessage.Command(SlotId(slots.random(this)), GuestCommand.entries.random(this))
            13 -> HostMessage.Post(SlotId(slots.random(this)), "{}")
            14 -> if (nextInt(4) == 0) GuestEvent.HostReloaded else GuestEvent.Loaded(pick(live))
            else -> HostMessage.Find(SlotId(slots.random(this)), nextLong(1, 9), "needle", forward = true, next = nextBoolean())
        }
    }

    /**
     * What must hold after every step, told from the effects alone: the account of live views is kept by replaying
     * `Create` and `Destroy`, not by reading the rules' own tables.
     */
    private fun violation(history: List<GuestEvent>): String? {
        var guests = Guests.none(server)
        val live = HashSet<ViewId>()
        val shown = HashSet<ViewId>()
        val waits = HashSet<ViewId>()
        for ((index, event) in history.withIndex()) {
            val before = guests
            val step = guests.step(event)
            guests = step.guests
            val named = (event as? HostMessage.Sync)?.slots?.map { it.id }?.toSet()
            for (effect in step.effects) {
                val at = "step $index ($event): $effect"
                when (effect) {
                    is GuestEffect.Create -> {
                        if (!live.add(effect.view)) return "$at makes a view that exists"
                        if (effect.opener != null && effect.opener !in live) return "$at names an opener that is gone"
                    }
                    is GuestEffect.Destroy -> {
                        if (!live.remove(effect.view)) return "$at ends a view that does not exist"
                        shown -= effect.view
                        waits -= effect.view
                    }
                    is GuestEffect.Report -> {
                        val slot = effect.report.slot
                        val known = slot in before.bound || slot in guests.bound || named?.contains(slot) == true ||
                            event is HostMessage.Find || event is HostMessage.InsertCss
                        if (!known) return "$at tells a placeholder nobody named"
                    }
                    else -> {
                        val view = when (effect) {
                            is GuestEffect.Move -> effect.view
                            is GuestEffect.Show -> effect.view.also { shown += it }
                            is GuestEffect.Hide -> effect.view.also { if (!shown.remove(it)) return "$at hides a view that is not shown" }
                            is GuestEffect.Load -> effect.view.also {
                                if (!server.allowsGuest(effect.url) || effect.url.text == "about:blank") return "$at loads a page it must not"
                            }
                            is GuestEffect.Reload -> effect.view
                            is GuestEffect.GoBack -> effect.view
                            is GuestEffect.GoForward -> effect.view
                            is GuestEffect.Focus -> effect.view.also { if (it !in shown) return "$at gives keys to a hidden view" }
                            is GuestEffect.Blur -> effect.view
                            is GuestEffect.Configure -> effect.view
                            is GuestEffect.Deliver -> effect.view
                            is GuestEffect.Edit -> effect.view
                            is GuestEffect.Find -> effect.view
                            is GuestEffect.StopFind -> effect.view
                            is GuestEffect.InsertCss -> effect.view
                            is GuestEffect.Capture -> effect.view.also { if (it !in shown) return "$at pictures a hidden view" }
                            is GuestEffect.Redirect -> effect.view
                            is GuestEffect.StartWait -> effect.view.also { waits += it }
                            is GuestEffect.CancelWait -> effect.view.also { waits -= it }
                            is GuestEffect.Create, is GuestEffect.Destroy, is GuestEffect.Report -> error("handled above")
                        }
                        if (view !in live) return "$at acts on a view that does not exist"
                    }
                }
            }
            val tables = guests.all.map { it.view }
            if (tables.size != tables.toSet().size) return "step $index ($event): a view is in two places"
            if (tables.toSet() != live) return "step $index ($event): views $live exist but the rules know $tables"
            val unshown = (guests.kept.values + guests.waiting.values).map { it.view }
            if (unshown.any { it in shown }) return "step $index ($event): a page without a placeholder is in view"
            if (unshown.toSet() != waits) return "step $index ($event): $unshown wait but timers run for $waits"
            if (guests.bound.values.any { it.shown != (it.view in shown) }) return "step $index ($event): shown views differ"
            if (guests.bound.any { (id, guest) -> guest.slot != id }) return "step $index ($event): a page is bound under another name"
            if (guests.waiting.size > Guests.MAX_WAITING) return "step $index ($event): too many windows wait"
            if (guests.all.size > GuestLimits.MAX_SLOTS + Guests.MAX_WAITING + keys.size) return "step $index ($event): pages pile up"
        }
        // Once every placeholder is gone and every wait has ended, nothing is left.
        guests = guests.step(sync()).guests
        for (guest in guests.all) guests = guests.step(GuestEvent.WaitExpired(guest.view)).guests
        return if (guests.all.isEmpty()) null else "after everything went away, ${guests.all.map { it.view }} remain"
    }

    private fun history(seed: Int, length: Int): List<GuestEvent> {
        val random = Random(seed)
        var guests = Guests.none(server)
        return List(length) { random.event(guests).also { guests = guests.step(it).guests } }
    }

    /** Takes events away while the history still goes wrong, so the report names few of them. */
    private fun shrink(history: List<GuestEvent>): List<GuestEvent> {
        var smallest = history
        var at = 0
        while (at < smallest.size) {
            val without = smallest.filterIndexed { index, _ -> index != at }
            if (violation(without) != null) smallest = without else at += 1
        }
        return smallest
    }

    // spec: UI-682, UI-698, UI-1720, UI-1724
    @Test fun noOrderOfEventsLosesOrDoublesAView() {
        var bound = 0
        var kept = 0
        var waiting = 0
        var reclaimed = 0
        for (seed in 1..3000) {
            val history = history(seed, length = 40)
            violation(history)?.let { first ->
                val small = shrink(history)
                fail("seed $seed: $first\nshortest history found (${small.size} events): ${violation(small)}\n" + small.joinToString("\n"))
            }
            var guests = Guests.none(server)
            for (event in history) {
                val step = guests.step(event)
                if (step.effects.any { it is GuestEffect.CancelWait } && step.guests.bound.size > guests.bound.size) reclaimed += 1
                guests = step.guests
                bound += guests.bound.size
                kept += guests.kept.size
                waiting += guests.waiting.size
            }
        }
        // The histories did reach the states worth checking.
        assertTrue(bound > 10_000 && kept > 1_000 && waiting > 1_000 && reclaimed > 100, "bound $bound, kept $kept, waiting $waiting, taken back $reclaimed")
    }
}
