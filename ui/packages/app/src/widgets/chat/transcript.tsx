/**
 * `omfp:transcript`: the selected thread's transcript, virtualized with `@tanstack/react-virtual` (UI-042): only the
 * items around the viewport are in the DOM, heights are measured as they render, and the view follows the bottom
 * while pinned. Receipts stay visible while loading (UI-1973).
 * The transcript handles PageUp/PageDown/Home/End itself (WebKitGTK does not scroll a focused
 * container, S-11) and the transcript-scope `nav.*` commands (UI-095): `j`/`k` page through an item taller than the
 * viewport before moving on (UI-370), `Ctrl-d`/`Ctrl-u` and PageDown/PageUp scroll and keep the focus while the
 * focused item shows (UI-371). Every scroll is instant, so no motion setting changes them. A user message offers
 * "Fork from here" (UI-660), `:fork` forks from the current message (UI-663) and `:copy` copies it as Markdown
 * (UI-790); each message row is a context menu target (`data-omfp-message`, its transcript index), and both commands
 * take that index as their argument (UI-315, UI-316). A message sent on another day than
 * the one before it shows a day separator inside its item, so `j`/`k` never stop on one (UI-750). `/` searches the
 * conversation, visiting the query's occurrences and highlighting them in the rendered rows (UI-730, UI-736,
 * search.ts). Over its right edge, beside the scrollbar, it draws the widget of the `transcriptRail` shell slot (a
 * flavor's) and tells it, through `TranscriptViewScope`, the conversation's outline, the focused row, the search's
 * matches and each scroll with whether the user caused it (`ScrollIntent`: never a follow of the bottom, a restore, the
 * jump to the bottom or a clamp), and lets it scroll to a row for the user (UI-1250).
 */

import type { ThreadState } from "@omfp/core";
import { Button, Icon, IconButton, Progress, SearchField } from "omfp/kit";
import {
  arrivalScroll,
  atBottom,
  type DayMark,
  daySeparator,
  elementScroll,
  estimateTranscriptRowHeight,
  farFromBottom,
  halfPageScrollTop,
  highlightRegistry,
  type ItemEdges,
  isScrollUpKey,
  transcriptItems as items,
  keyScrollTop,
  type MessageView,
  type MoveCommand,
  mountScrollTop,
  movedUpByUser,
  type NavCommand,
  navTarget,
  nextScrollPosition,
  type PinEvent,
  ProgrammaticScrolls,
  pagerScroll,
  pinReducer,
  type TranscriptRowContent as RowContent,
  refocusAfterScroll,
  transcriptRowContent as rowContent,
  SCOPE_ATTRIBUTE,
  ScrollIntent,
  type ScrollPosition,
  type SearchCursor,
  type SearchMarks,
  ShellSlot,
  scrollPosition,
  searchMatchingBlocks,
  searchMatchingSteps,
  searchOccurrenceIndex,
  searchPattern,
  searchRevealScroll,
  startOfDay,
  stepSearch,
  strings,
  TouchScrollGuard,
  type TranscriptDetail,
  type TranscriptItem,
  type TranscriptScrollListener,
  type TranscriptView,
  TranscriptViewScope,
  type Turn,
  transcriptOutline,
  transcriptTurn as turnOf,
  useAnnounce,
  useCommand,
  useConversationActions,
  useReportError,
  useSupports,
  useThreadActions,
  useVirtualizer,
  useWindowState,
} from "omfp/sdk";
import {
  type KeyboardEvent,
  memo,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { ImageViewer } from "./image-viewer.tsx";
import { InterruptedTurn } from "./interrupted.tsx";
import { blockCardKey, MessageRow, NoticeRowView, SystemRowView, stepKey } from "./message.tsx";
import { PendingMessages } from "./pending.tsx";
import type { WidgetProps } from "./props.ts";
import { collapsedThinkingHints, NO_MARKS, revealInline, textRanges, useSearchHighlights } from "./search.ts";
import { useLoadingDelivery } from "./sending.tsx";
import { measurementsKey, pinKey, useChatDetail, useClock, useExpandCards, useSelectedThread } from "./state.ts";

/** Fallback height assumed when a row index is out of bounds. */
const DEFAULT_ROW_PX = 80;
/** Items rendered beyond each edge of the viewport. */
const OVERSCAN = 6;

/** Where the virtualizer's rows start, from the scroll container's top: the list sits below the content's padding. */
function listOffset(container: HTMLElement, list: HTMLElement): number {
  const rect = container.getBoundingClientRect();
  return rect.height === 0 ? 0 : list.getBoundingClientRect().top - rect.top + container.scrollTop;
}

/** Active deferred scroll offset held by `@tanstack/virtual-core` during iOS touch scrolling (0 when none). */
function holdOffsetOf(
  virtualizer: Pick<
    ReturnType<typeof useVirtualizer<HTMLDivElement, Element>>,
    "getVirtualItems" | "measurementsCache"
  > | null,
): number {
  if (virtualizer === null) {
    return 0;
  }
  const first = virtualizer.getVirtualItems()[0];
  if (first === undefined) {
    return 0;
  }
  const layout = virtualizer.measurementsCache[first.index];
  return layout === undefined ? 0 : layout.start - first.start;
}

/** Scroll offset in layout coordinates (`measurementsCache` space), invariant across iOS deferred-hold offsets. */
function layoutScrollTop(
  container: HTMLElement,
  virtualizer: Pick<
    ReturnType<typeof useVirtualizer<HTMLDivElement, Element>>,
    "getVirtualItems" | "measurementsCache"
  > | null,
): number {
  return container.scrollTop + holdOffsetOf(virtualizer);
}

/** Whether a scrollable descendant inside `container` holding `target` can still scroll up toward its start. */
function innerScrollsUp(target: EventTarget, container: HTMLElement | null): boolean {
  if (!(target instanceof Element) || container === null) {
    return false;
  }
  for (
    let element: Element | null = target;
    element !== null && element !== container;
    element = element.parentElement
  ) {
    if (
      element.scrollTop > 0 &&
      element.scrollHeight > element.clientHeight &&
      /auto|scroll/.test(getComputedStyle(element).overflowY)
    ) {
      return true;
    }
  }
  return false;
}
/** No search matches for the rail slot while the search is closed. */
const NO_MATCHES: readonly number[] = [];

const NAV: readonly { id: NavCommand; title: string }[] = [
  { id: "nav.next", title: strings.chat.nav.next },
  { id: "nav.prev", title: strings.chat.nav.prev },
  { id: "nav.top", title: strings.chat.nav.top },
  { id: "nav.bottom", title: strings.chat.nav.bottom },
  { id: "nav.halfDown", title: strings.chat.nav.halfDown },
  { id: "nav.halfUp", title: strings.chat.nav.halfUp },
];

/** Keys typed into these edit or move within them; the transcript leaves them alone. */
const CONTROLS = 'input, textarea, select, button, [contenteditable="true"], [role="radio"], [role="checkbox"]';

export function TranscriptWidget(_props: WidgetProps) {
  const { threadId, view } = useSelectedThread();
  const detail = useChatDetail();
  if (threadId === undefined || view === undefined) {
    return <ThreadPlaceholder threadId={threadId} />;
  }
  return (
    <Transcript
      key={threadId}
      threadId={threadId}
      state={view.state}
      detail={detail}
      footer={
        <>
          <PendingMessages threadId={threadId} state={view.state} />
          <InterruptedTurn threadId={threadId} />
        </>
      }
    />
  );
}

/** Shown while no thread is selected or its snapshot has not arrived yet. */
export function ThreadPlaceholder({ threadId }: { threadId: string | undefined }) {
  return threadId === undefined ? (
    <div className="omfp-chat__empty" data-testid="no-thread">
      {strings.chat.noThread}
    </div>
  ) : (
    <LoadingThread threadId={threadId} />
  );
}

/** The creation receipt can precede the first transcript snapshot (UI-1973). */
function LoadingThread({ threadId }: { threadId: string }) {
  const delivery = useLoadingDelivery(threadId);
  const status = delivery.pending ?? delivery.sent;
  return (
    <div className="omfp-chat__empty" role="status" data-testid="thread-loading" data-thread-id={threadId}>
      {status && <span>{status}</span>}
      <Progress className="omfp-chat__loading" label={strings.chat.loading} />
    </div>
  );
}

/** Announces when the agent starts and finishes working (UI-092). */
function useSettledAnnouncements(settled: boolean): void {
  const announce = useAnnounce();
  const previous = useRef(settled);
  useEffect(() => {
    if (previous.current !== settled) {
      previous.current = settled;
      announce(settled ? strings.chat.announce.settled : strings.chat.announce.working);
    }
  }, [announce, settled]);
}

/**
 * The start of today in the local time zone; it moves on just after local midnight, so the day separators' `Today` and
 * `Yesterday` stay true in a window left open overnight (UI-750).
 */
function useToday(): number {
  const [today, setToday] = useState(() => startOfDay(Date.now()));
  useEffect(() => {
    const tomorrow = new Date(today);
    tomorrow.setDate(tomorrow.getDate() + 1);
    // A second past midnight: a timer never fires early, but the new day must have begun when it does.
    const timer = setTimeout(() => setToday(startOfDay(Date.now())), tomorrow.getTime() - Date.now() + 1000);
    return () => clearTimeout(timer);
  }, [today]);
  return today;
}

/**
 * One thread's transcript; mount it with `key={threadId}` so a fresh scroll container never shows another thread's
 * position. `footer` (the pending interactions, UI-070) sits after the list inside the same scroll container. `place`
 * keeps its scrolling apart from another transcript of the same thread (UI-2133).
 */
export function Transcript({
  threadId,
  place = threadId,
  state,
  detail,
  footer,
}: {
  threadId: string;
  place?: string;
  state: ThreadState;
  detail: TranscriptDetail;
  footer?: ReactNode;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const [pin, setPin] = useWindowState(pinKey(place));
  const [searching, setSearching] = useState(false);
  const [query, setQuery] = useState("");
  const searchInput = useRef<HTMLInputElement>(null);
  useCommand({
    id: "nav.search",
    title: strings.shell.commands.search,
    aliases: ["search"],
    run: () => {
      setSearching(true);
      queueMicrotask(() => searchInput.current?.focus());
    },
  });
  const pinRef = useRef(pin);
  const pinned = useRef(pin.pinned);
  const savedLayoutTop = useRef(pin.scrollTop);
  // Updated as soon as an event changes it, not at the next render: a follow in between must not pull an unpinned
  // view back to the bottom. Only publish to WindowStore when `pinned` flips (or on unmount), so unpinned scrolling
  // does not re-render `<Transcript>` on every scroll frame (UI-191).
  const dispatch = useCallback(
    (event: PinEvent) => {
      const previous = pinRef.current;
      const next = pinReducer(previous, event);
      if (next === previous) {
        return;
      }
      const pinnedChanged = next.pinned !== previous.pinned;
      pinRef.current = next;
      pinned.current = next.pinned;
      if (pinnedChanged) {
        setPin(next);
      }
    },
    [setPin],
  );
  /** Where the last scroll event or follow left the view; a scroll up from there unpins (UI-042). */
  const lastPosition = useRef<ScrollPosition | undefined>(undefined);
  /** The view is unpinned far enough above the end to offer jumping back to it (UI-044). */
  const [far, setFar] = useState(false);
  // The same list (and so the same item keys) while only the streaming reply changes (UI-191).
  const rows = items(state, detail);
  const stateRef = useRef(state);
  stateRef.current = state;
  const rowsRef = useRef(rows);
  rowsRef.current = rows;
  const widthRef = useRef(typeof window === "undefined" ? 680 : window.innerWidth);
  const listOffsetRef = useRef<number | undefined>(undefined);
  const readListOffset = useCallback(() => {
    if (listOffsetRef.current !== undefined) {
      return listOffsetRef.current;
    }
    const container = containerRef.current;
    const list = listRef.current;
    if (container === null || list === null) {
      return 0;
    }
    const measured = listOffset(container, list);
    listOffsetRef.current = measured;
    return measured;
  }, []);
  const syncLayoutMetrics = useCallback(() => {
    const container = containerRef.current;
    const content = contentRef.current;
    const list = listRef.current;
    const width = content?.clientWidth || container?.clientWidth || 0;
    if (width > 0) {
      widthRef.current = width;
    }
    if (container !== null && list !== null) {
      listOffsetRef.current = listOffset(container, list);
    }
  }, []);
  const estimateSize = useCallback((index: number) => {
    const row = rowsRef.current[index];
    return row === undefined ? DEFAULT_ROW_PX : estimateTranscriptRowHeight(stateRef.current, row, widthRef.current);
  }, []);
  const pattern = useMemo(() => searchPattern(query), [query]);
  const matches = useMemo(
    () =>
      pattern === undefined
        ? []
        : rows.flatMap((row, index) => {
            const content = rowContent(state, row);
            return content?.type === "message" && searchMatchingBlocks(content.view, pattern).length > 0 ? [index] : [];
          }),
    [pattern, rows, state],
  );
  // Mounting returns to where the user had scrolled up to, else to the bottom. Until the content is tall enough to
  // reach that position (items are measured after they render), the target is re-applied and the clamped scroll
  // events it causes are not stored; any user scrolling ends the restore.
  const restoring = useRef<number | undefined>(mountScrollTop(pin));
  const [measurements, setMeasurements] = useWindowState(measurementsKey(place));
  const [initialMeasurements] = useState(() => [...measurements]);
  // A new `getItemKey` makes the virtualizer lay out every item again: keep it while the rows stay the same.
  const getItemKey = useCallback((index: number) => rows[index]?.key ?? index, [rows]);
  const clock = useClock();
  /** Which scroll events the user caused, as the rail slot hears them (UI-1250). */
  const [intent] = useState(() => new ScrollIntent());
  /** Recent programmatic writes by the app/virtualizer, so stale async `scroll` echoes never unpin or re-pin. */
  const [programmatic] = useState(() => new ProgrammaticScrolls());
  /** Touch gesture guard: pauses follow while touching and blocks near-bottom thumb-lift wobble re-pinning. */
  const [touchGuard] = useState(() => new TouchScrollGuard());
  const activeTouch = useRef<AbortController | null>(null);
  /** Whether a pointer drag on the scrollbar is active. */
  const holdingScrollbar = useRef(false);
  /** Previous rows and live virtualizer reference, to anchor an unpinned view when rows above fold or change. */
  const prevRows = useRef(rows);
  const virtualizerRef = useRef<ReturnType<typeof useVirtualizer<HTMLDivElement, Element>> | null>(null);
  const pendingRowShift = useRef(0);
  let rowAnchor: { readonly row: TranscriptItem | undefined; readonly start: number } | undefined;
  if (
    rows !== prevRows.current &&
    !pinned.current &&
    restoring.current === undefined &&
    containerRef.current !== null &&
    listRef.current !== null &&
    virtualizerRef.current !== null
  ) {
    const viewTop = layoutScrollTop(containerRef.current, virtualizerRef.current) - readListOffset() + 1;
    virtualizerRef.current.getTotalSize();
    const prev = virtualizerRef.current.measurementsCache;
    const visible = prev.find((item) => item.end > viewTop);
    if (visible !== undefined) {
      rowAnchor = { row: prevRows.current[visible.index], start: visible.start };
    }
  }
  const virtualizer = useVirtualizer({
    initialMeasurementsCache: initialMeasurements,
    count: rows.length,
    getScrollElement: () => containerRef.current,
    estimateSize,
    overscan: OVERSCAN,
    getItemKey,
    initialOffset:
      restoring.current ??
      ((instance) =>
        Math.max(
          0,
          instance.getTotalSize() -
            (containerRef.current?.clientHeight || (typeof window === "undefined" ? 600 : window.innerHeight)),
        )),
    // Its corrections (a row measured above the view) are no scroll of the user's and must never re-pin an unpinned
    // view. Pre-grow the list container before scrolling when a tall unmeasured row above expands near the bottom so
    // `elementScroll` does not clamp to the stale height; its scrolls for `nav.*` or search, while the user scrolls,
    // are still reported to the rail as theirs.
    scrollToFn: (offset, options, instance) => {
      const list = listRef.current;
      if (list !== null) {
        const total = instance.getTotalSize();
        const currentHeight = Number.parseFloat(list.style.height);
        if (!Number.isFinite(currentHeight) || total > currentHeight) {
          list.style.height = `${total}px`;
        }
      }
      const container = containerRef.current;
      const target =
        pinned.current && restoring.current === undefined && container !== null
          ? Math.min(offset, container.scrollHeight)
          : offset;
      elementScroll(target, options, instance);
      if (container !== null) {
        const now = scrollPosition(container);
        const time = clock.now();
        if (pinned.current) {
          programmatic.recordFollow(now.scrollTop, time);
        } else {
          programmatic.recordAdjust(now.scrollTop, time);
          savedLayoutTop.current = layoutScrollTop(container, instance);
        }
        lastPosition.current = now;
        if (!intent.active(time)) {
          intent.wrote(now.scrollTop);
        }
      }
    },
  });
  virtualizerRef.current = virtualizer;
  if (rows !== prevRows.current) {
    prevRows.current = rows;
    if (rowAnchor !== undefined) {
      const nextIndex = sameRow(rows, rowAnchor.row);
      if (nextIndex >= 0) {
        virtualizer.getTotalSize();
        const nextItem = virtualizer.measurementsCache[nextIndex];
        if (nextItem !== undefined && nextItem.start !== rowAnchor.start) {
          pendingRowShift.current += nextItem.start - rowAnchor.start;
        }
      }
    }
  }
  // Pinned or restoring, follow owns the scroll position. Unpinned, compensate first measurements starting above the
  // viewport top and re-measurements entirely above it (so collapsing cards, images or diagrams above never jump the
  // reading position, while a streaming item spanning the fold never drags the viewport down).
  virtualizer.shouldAdjustScrollPositionOnItemSizeChange = (item, _delta, instance) => {
    if (pinned.current || restoring.current !== undefined) {
      return false;
    }
    const offset = readListOffset();
    const scrollOffset = instance.scrollOffset ?? 0;
    const top = item.start + offset;
    if (!instance.itemSizeCache.has(item.key)) {
      return top < scrollOffset;
    }
    return top + item.size <= scrollOffset;
  };
  // Unmounting (a thread switch) keeps only actually measured sizes and commits the last unpinned layout scrollTop:
  // saving unmeasured estimates would poison `itemSizeCache` on remount and skip first-measure compensation.
  useEffect(
    () => () => {
      activeTouch.current?.abort();
      setMeasurements(virtualizer.takeSnapshot());
      const current = pinRef.current;
      const top = restoring.current ?? savedLayoutTop.current;
      setPin((previous) => {
        const scrollTop = current.pinned ? previous.scrollTop : top;
        return previous.pinned === current.pinned && previous.scrollTop === scrollTop
          ? previous
          : { pinned: current.pinned, scrollTop };
      });
    },
    [setMeasurements, setPin, virtualizer],
  );
  /** The rail slot's listeners of the scrolls (UI-1250). */
  const scrollListeners = useRef(new Set<TranscriptScrollListener>());
  const [current, setCurrent] = useState<number | undefined>(undefined);
  const today = useToday();
  useSettledAnnouncements(state.settled);
  const threadActions = useThreadActions();
  const reportError = useReportError();
  // A fork finds its entry in the session tree, then forks there.
  const forksThreads = useSupports("threads.fork");
  const readsTree = useSupports("thread.tree", threadId);
  const canFork = forksThreads && readsTree;
  const latestState = useRef(state);
  latestState.current = state;
  // One stable function for every row, so a render does not render the rows again (UI-191).
  const forkAt = useCallback(
    (index: number) => {
      const message = latestState.current.transcript[index]?.message;
      if (message !== undefined) {
        void threadActions.forkAtMessage(threadId, message);
      }
    },
    [threadActions, threadId],
  );
  const latestCurrent = useRef(current);
  latestCurrent.current = current;
  /** The row holding the focus, else the current one (`j`/`k`); `undefined` without either. */
  const focusedRow = (): TranscriptItem | undefined => {
    const focused = document.activeElement?.closest<HTMLElement>("[data-index]")?.dataset.index;
    const position = focused === undefined ? latestCurrent.current : Number(focused);
    return position === undefined ? undefined : rows[position];
  };
  /**
   * The row of the message whose transcript index is the first argument (a context menu's message, UI-315), else the
   * focused row.
   */
  const targetRow = (args: readonly string[] | undefined): TranscriptItem | undefined => {
    const [argument] = args ?? [];
    if (argument === undefined) {
      return focusedRow();
    }
    return /^\d+$/.test(argument)
      ? rows.find((row) => row.kind.type === "message" && row.kind.index === Number(argument))
      : undefined;
  };
  /** The transcript index of `row`'s message when it is one to fork from (the user's or an answer). */
  const forkable = (row: TranscriptItem | undefined): number | undefined => {
    const message = row?.kind.type === "message" ? state.transcript[row.kind.index]?.message : undefined;
    return row?.kind.type === "message" && (message?.role === "user" || message?.role === "assistant")
      ? row.kind.index
      : undefined;
  };
  useCommand({
    id: "thread.fork",
    title: strings.shell.commands.fork,
    description: strings.shell.commands.forkDescription,
    aliases: ["fork"],
    scope: "transcript",
    // A context menu offers it on the messages it forks from only (UI-316).
    enabled: (args) => canFork && (args === undefined || args.length === 0 || forkable(targetRow(args)) !== undefined),
    run: (args) => {
      const index = forkable(targetRow(args));
      if (index === undefined) {
        reportError(strings.shell.fork.noMessage);
      } else {
        forkAt(index);
      }
    },
  });
  const conversation = useConversationActions();
  // `:copy` copies the focused message (or the one a context menu names), else the whole conversation (UI-790).
  useCommand({
    id: "thread.copy",
    title: strings.shell.commands.copy,
    description: strings.shell.commands.copyDescription,
    aliases: ["copy"],
    scope: "transcript",
    // A thread id (`:copy <id>`) is the global command's: this one takes a message index only.
    enabled: (args) => {
      const [first] = args ?? [];
      return first === undefined || /^\d+$/.test(first);
    },
    run: (args) => {
      const row = targetRow(args);
      const content = row === undefined ? undefined : rowContent(state, row);
      void (content?.type === "message" ? conversation.copyMessage(content.view) : conversation.copy(threadId));
    },
  });

  /** Scrolls to the restore target or, while pinned, to the bottom. A pinned view the user moved up since the last
   * scroll or follow unpins instead, even before its scroll event arrives (WebKitGTK sends it at the next frame,
   * after the render a streamed delta caused), unless the position is a stale echo of an earlier follow write. */
  const follow = useCallback(
    (container: HTMLElement) => {
      const time = clock.now();
      const target = restoring.current;
      if (target !== undefined) {
        container.scrollTop = target;
        const now = scrollPosition(container);
        programmatic.recordAdjust(now.scrollTop, time);
        intent.wrote(now.scrollTop);
        lastPosition.current = now;
        if (
          now.scrollTop >= target - 1 &&
          (rowsRef.current.length === 0 || (listRef.current?.childElementCount ?? 0) > 0)
        ) {
          restoring.current = undefined;
        }
        setFar(farFromBottom(now));
        return;
      }
      const prev = lastPosition.current;
      const scrollbarMovedUp =
        holdingScrollbar.current &&
        prev !== undefined &&
        container.scrollTop < prev.scrollTop &&
        container.scrollHeight - container.scrollTop - container.clientHeight >= 1;
      const userMovedUp = movedUpByUser(prev, container) && !programmatic.hasFollow(container.scrollTop, time);
      if (pinned.current && (userMovedUp || scrollbarMovedUp)) {
        if (touchGuard.holding()) {
          touchGuard.noteScrolledUp();
        }
        dispatch({ type: "userScrollUp" });
        const now = scrollPosition(container);
        lastPosition.current = now;
        savedLayoutTop.current = layoutScrollTop(container, virtualizerRef.current);
        setFar(farFromBottom(now));
        return;
      }
      if (pinned.current) {
        // While a finger rests on the transcript, hold still so incoming text does not jump under the user's thumb.
        if (touchGuard.holding()) {
          setFar(farFromBottom(scrollPosition(container)));
          return;
        }
        // Leave a small upward step (<= 1 px) alone when the scrollable range did not shrink, so slow 120 Hz, touch
        // or scrollbar scrolls accumulate past 1 px and unpin instead of snapping back to the bottom.
        const endNow = container.scrollHeight - container.clientHeight;
        const endPrev = prev === undefined ? 0 : prev.scrollHeight - prev.clientHeight;
        const up = prev === undefined ? 0 : prev.scrollTop - container.scrollTop;
        const smallUp =
          prev !== undefined &&
          endNow >= endPrev &&
          up > 0 &&
          up <= 1 &&
          container.scrollHeight - container.scrollTop - container.clientHeight >= 1;
        const maxTop = Math.max(0, endNow);
        const alreadyAtEnd =
          prev !== undefined &&
          container.scrollHeight === prev.scrollHeight &&
          container.clientHeight === prev.clientHeight &&
          container.scrollTop >= maxTop;
        if (!smallUp && !alreadyAtEnd) {
          // Instant: a smooth follow keeps animating while the user scrolls up, and its scroll events near the bottom
          // pin the view again.
          container.scrollTop = container.scrollHeight;
          const now = scrollPosition(container);
          programmatic.recordFollow(now.scrollTop, time);
          intent.wrote(now.scrollTop);
          lastPosition.current = now;
          setFar(farFromBottom(now));
          return;
        }
      }
      setFar(farFromBottom(scrollPosition(container)));
    },
    [clock, dispatch, intent, programmatic, touchGuard],
  );
  /** The user scrolls the view: the restore ends and the scroll is theirs (UI-1250). */
  const userScrolls = () => {
    restoring.current = undefined;
    programmatic.clear();
    touchGuard.clear();
    intent.input(clock.now());
  };
  /**
   * A press on the container itself is on its scrollbar: what it drags or pages is the user's until the press ends,
   * wherever the button is released, or at the first move with no button held (an engine may send no `pointerup` after
   * a scrollbar drag).
   */
  const pressScrollbar = () => {
    holdingScrollbar.current = true;
    intent.hold();
    const done = new AbortController();
    const end = () => {
      holdingScrollbar.current = false;
      done.abort();
      intent.release(clock.now(), true);
    };
    const options = { capture: true, signal: done.signal };
    window.addEventListener("pointerup", end, options);
    window.addEventListener("pointercancel", end, options);
    window.addEventListener("pointermove", (event) => event.buttons === 0 && end(), options);
  };
  /**
   * A touch scrolls the view while it lasts, and one that moved flings on a while. Its moves and its end go to the
   * element it started on, listened to there: once a row leaves the rendered window, they no longer bubble up here.
   */
  const touch = (target: EventTarget, startY: number | undefined) => {
    activeTouch.current?.abort();
    intent.hold();
    touchGuard.start(startY);
    let moved = false;
    const done = new AbortController();
    activeTouch.current = done;
    const end = () => {
      if (activeTouch.current === done) {
        activeTouch.current = null;
      }
      done.abort();
      const time = clock.now();
      touchGuard.end(time);
      intent.release(time, moved);
      const container = containerRef.current;
      if (container !== null && pinned.current) {
        follow(container);
      }
    };
    const options = { signal: done.signal };
    target.addEventListener(
      "touchmove",
      (event) => {
        moved = true;
        const direction = touchGuard.move((event as TouchEvent).touches?.[0]?.clientY);
        // Dragging a finger down scrolls the transcript up (UI-042): unpin at once unless a nested scroller takes it.
        if (direction === "up" && pinned.current && !innerScrollsUp(target, containerRef.current)) {
          dispatch({ type: "userScrollUp" });
          const container = containerRef.current;
          if (container !== null) {
            savedLayoutTop.current = layoutScrollTop(container, virtualizerRef.current);
          }
        }
      },
      options,
    );
    target.addEventListener("touchend", end, options);
    target.addEventListener("touchcancel", end, options);
  };
  /** Back to the end, following it again (UI-044): instant, like a follow, at every motion level. */
  const jumpToBottom = () => {
    const container = containerRef.current;
    if (container === null) {
      return;
    }
    restoring.current = undefined;
    touchGuard.clear();
    dispatch({ type: "pin" });
    container.scrollTop = container.scrollHeight;
    const now = scrollPosition(container);
    const time = clock.now();
    programmatic.recordFollow(now.scrollTop, time);
    intent.wrote(now.scrollTop);
    lastPosition.current = now;
    setFar(false);
    // The button goes away: the keyboard stays on the transcript.
    container.focus({ preventScroll: true });
  };
  // Measure layout width and list padding once mounted so height estimates and first-measure offsets need no reflows.
  useLayoutEffect(() => {
    syncLayoutMetrics();
  }, [syncLayoutMetrics]);
  // Every render (new items, measured heights, streaming deltas) preserves the anchor across row folds above an
  // unpinned viewport, or follows the bottom / restore target.
  useLayoutEffect(() => {
    const container = containerRef.current;
    if (container === null) {
      pendingRowShift.current = 0;
      return;
    }
    const shift = pendingRowShift.current;
    pendingRowShift.current = 0;
    if (shift !== 0 && !pinned.current && restoring.current === undefined) {
      container.scrollTop = Math.max(0, container.scrollTop + shift);
      const now = scrollPosition(container);
      const time = clock.now();
      programmatic.recordAdjust(now.scrollTop, time);
      lastPosition.current = now;
      savedLayoutTop.current = layoutScrollTop(container, virtualizer);
      if (!intent.active(time)) {
        intent.wrote(now.scrollTop);
      }
    }
    follow(container);
  });
  // Growth outside this component's renders (the interactions footer) too, and the view's own height: a phone's
  // keyboard takes half of it (UI-1866).
  useEffect(() => {
    const container = containerRef.current;
    const content = contentRef.current;
    if (container === null || content === null || typeof ResizeObserver === "undefined") {
      return;
    }
    const observer = new ResizeObserver(() => {
      syncLayoutMetrics();
      follow(container);
    });
    observer.observe(content);
    observer.observe(container);
    return () => observer.disconnect();
  }, [follow, syncLayoutMetrics]);
  // A navigation command moved the current item: focus it, now if it is rendered, else once it is (a far move renders
  // it after its scroll).
  const focusPending = useRef(false);
  useEffect(() => {
    if (!focusPending.current || current === undefined) {
      return;
    }
    const element = containerRef.current?.querySelector<HTMLElement>(`[data-index="${current}"]`);
    if (element !== null && element !== undefined) {
      focusPending.current = false;
      element.focus({ preventScroll: true });
    }
  });
  const focusItem = (index: number) => {
    const element = containerRef.current?.querySelector<HTMLElement>(`[data-index="${index}"]`);
    focusPending.current = element === null || element === undefined;
    element?.focus({ preventScroll: true });
    setCurrent(index);
  };

  /** The rendered item `index`'s edges relative to the viewport's top; `undefined` when it is not in the DOM. */
  const edges = (container: HTMLElement, index: number): ItemEdges | undefined => {
    const element = container.querySelector(`[data-index="${index}"]`);
    if (element === null) {
      return undefined;
    }
    const view = container.getBoundingClientRect().top;
    const rect = element.getBoundingClientRect();
    return { top: rect.top - view, bottom: rect.bottom - view };
  };

  /** Scrolls to `top` for a user's command; a move up unpins (moving down, the scroll event pins at the bottom). */
  const userScrollTo = (container: HTMLElement, top: number) => {
    userScrolls();
    if (top < container.scrollTop) {
      dispatch({ type: "userScrollUp" });
    }
    container.scrollTop = top;
    if (!pinned.current) {
      savedLayoutTop.current = layoutScrollTop(container, virtualizer);
    }
  };

  /** The row at the view's top, from the measurements (estimates for rows never rendered). */
  const topRow = (): number | undefined => {
    const container = containerRef.current;
    const list = listRef.current;
    const extents = virtualizer.measurementsCache;
    if (container === null || list === null || extents.length === 0) {
      return undefined;
    }
    const top = layoutScrollTop(container, virtualizer) - readListOffset() + 1;
    const index = extents.findIndex((extent) => extent.end > top);
    return index < 0 ? extents.length - 1 : index;
  };

  /** Scrolls row `row` to the view's top for the rail slot (UI-1250): the user's scroll, up unpinning. */
  const scrollToRow = (row: number, focus: boolean) => {
    const container = containerRef.current;
    const list = listRef.current;
    const extent = virtualizer.measurementsCache[row];
    if (container === null || list === null || extent === undefined) {
      return;
    }
    restoring.current = undefined;
    // From the measurements (estimates for rows never rendered): the virtualizer keeps the row in place as rows above
    // it get measured.
    userScrollTo(container, Math.max(0, extent.start - holdOffsetOf(virtualizer) + readListOffset()));
    if (focus) {
      focusItem(row);
    }
  };

  /** After a scroll by a paging key, focuses the item at the viewport's top if the focused one left it (UI-371). */
  const refocus = (container: HTMLElement) => {
    const list = listRef.current;
    if (list === null) {
      return;
    }
    // Item positions are the virtualizer's, from the list's top.
    const offset = readListOffset();
    const extents = virtualizer.measurementsCache.map((item) => ({
      start: item.start + offset,
      end: item.end + offset,
    }));
    const target = refocusAfterScroll(
      current,
      extents,
      layoutScrollTop(container, virtualizer),
      container.clientHeight,
    );
    if (target !== undefined) {
      focusItem(target);
    }
  };

  const move = (command: MoveCommand, container: HTMLElement) => {
    // Paging and arrival apply to `j`/`k` from a focused item; with none, the first press focuses the last as before.
    const direction =
      current === undefined ? undefined : command === "nav.next" ? 1 : command === "nav.prev" ? -1 : undefined;
    const view = container.clientHeight;
    const focused = direction === undefined || current === undefined ? undefined : edges(container, current);
    // A focused item taller than the viewport pages before the move (UI-370).
    const step = direction === undefined || focused === undefined ? undefined : pagerScroll(direction, focused, view);
    if (step !== undefined) {
      userScrollTo(container, container.scrollTop + step);
      return;
    }
    const target = navTarget(command, current, rows.length);
    if (target < 0) {
      return;
    }
    const arrival = direction === undefined ? undefined : edges(container, target);
    const scroll =
      direction === undefined || arrival === undefined ? undefined : arrivalScroll(direction, arrival, view);
    userScrolls();
    if (scroll === undefined) {
      dispatch(target === rows.length - 1 ? { type: "pin" } : { type: "userScrollUp" });
      virtualizer.scrollToIndex(target, { align: "auto" });
    } else {
      // Reading on into a long item: the view is not at the end, the growth of a streaming reply must not pull it.
      dispatch({ type: "userScrollUp" });
      container.scrollTop += scroll;
    }
    focusItem(target);
  };

  const navigate = (command: NavCommand) => {
    const container = containerRef.current;
    if (container === null) {
      return;
    }
    if (command === "nav.halfDown" || command === "nav.halfUp") {
      const direction = command === "nav.halfDown" ? 1 : -1;
      userScrollTo(
        container,
        halfPageScrollTop(direction, container.scrollTop, container.clientHeight, container.scrollHeight),
      );
      refocus(container);
      return;
    }
    move(command, container);
  };
  // The registrations get one stable function that runs the latest `navigate`, so a render does not render them.
  const latestNavigate = useRef(navigate);
  latestNavigate.current = navigate;
  const runNav = useCallback((command: NavCommand) => latestNavigate.current(command), []);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const container = event.currentTarget;
    const target = event.target;
    if (
      !fromInside(event) ||
      (target instanceof Element && target !== container && target.closest(CONTROLS) !== null)
    ) {
      return;
    }
    const top = keyScrollTop(event.key, container.scrollTop, container.clientHeight, container.scrollHeight);
    if (isScrollUpKey(event.key) || top !== undefined || event.key === "ArrowDown" || event.key === " ") {
      userScrolls();
    }
    if (isScrollUpKey(event.key)) {
      dispatch({ type: "userScrollUp" });
    }
    if (top !== undefined) {
      event.preventDefault();
      if (
        event.key === "End" ||
        (event.key === "PageDown" &&
          atBottom({ scrollTop: top, scrollHeight: container.scrollHeight, clientHeight: container.clientHeight }))
      ) {
        dispatch({ type: "pin" });
      }
      container.scrollTop = top;
      if (event.key === "PageUp" || event.key === "PageDown") {
        refocus(container);
      }
    }
  };

  // Conversation search (UI-730, UI-736): where it is, how many occurrences each rendered matching row showed, and
  // whether the next paint brings the current occurrence into view.
  const [cursor, setCursor] = useState<SearchCursor | undefined>(undefined);
  const renderedOccurrences = useRef(new Map<number, number>());
  const revealPending = useRef(false);
  const expandCards = useExpandCards();
  const overlayRef = useRef<HTMLDivElement>(null);
  const visitMatch = (target: SearchCursor | undefined) => {
    if (target === undefined) return;
    userScrolls();
    dispatch({ type: "userScrollUp" });
    // A match in a collapsed thinking block shows: the message's matching thinking blocks expand.
    const row = rows[target.row];
    const content = row === undefined ? undefined : rowContent(state, row);
    if (row !== undefined && content?.type === "message" && pattern !== undefined) {
      const { view } = content;
      expandCards(
        searchMatchingBlocks(view, pattern).flatMap((index) => {
          const block = view.blocks[index];
          const key = block === undefined ? "" : blockCardKey(`${threadId}/${row.key}`, block, index);
          return block?.type === "thinking"
            ? [key]
            : block?.type === "steps"
              ? searchMatchingSteps(block.steps, pattern).flatMap((at) => {
                  const step = block.steps[at];
                  return step === undefined ? [] : [stepKey(threadId, key, step, at)];
                })
              : [];
        }),
      );
    }
    revealPending.current = true;
    // A row not rendered yet is scrolled to first; the paint once it renders shows the occurrence.
    if (containerRef.current?.querySelector(`[data-index="${target.row}"]`) == null) {
      virtualizer.scrollToIndex(target.row, { align: "start" });
    }
    setCursor(target);
    setCurrent(target.row);
  };
  const firstMatch = matches[0];
  const visitLatest = useRef(visitMatch);
  visitLatest.current = visitMatch;
  // With the I/O shown or hidden the rows are other ones (UI-2132): no place among them is the current one any more.
  const shownDetail = useRef(detail);
  useEffect(() => {
    if (shownDetail.current !== detail) {
      shownDetail.current = detail;
      setCurrent(undefined);
    }
  }, [detail]);
  // A new query, or a first match elsewhere, starts again at the first occurrence (expanding its thinking blocks).
  // biome-ignore lint/correctness/useExhaustiveDependencies: `detail` numbers the rows anew, as another query does
  useEffect(() => {
    if (searching) {
      visitLatest.current(
        firstMatch === undefined || pattern === undefined ? undefined : { row: firstMatch, occurrence: 0 },
      );
    }
  }, [firstMatch, pattern, searching, detail]);
  const searchAt = cursor === undefined ? -1 : matches.indexOf(cursor.row);
  /** The occurrences in the rendered matching rows, the current one apart; scrolls it into view after a visit. */
  const searchMarks = (): SearchMarks => {
    const list = listRef.current;
    const container = containerRef.current;
    if (pattern === undefined || list === null || container === null) {
      return NO_MARKS;
    }
    const matching = new Set(matches);
    const found: Range[] = [];
    let mark: Range | undefined;
    let markItem: Element | undefined;
    for (const item of Array.from(list.children)) {
      const index = Number(item.getAttribute("data-index") ?? Number.NaN);
      const row = matching.has(index) ? rows[index] : undefined;
      const content = row === undefined ? undefined : rowContent(state, row);
      if (content?.type !== "message") {
        continue;
      }
      const ranges = textRanges(item, pattern);
      renderedOccurrences.current.set(index, ranges.length);
      found.push(...collapsedThinkingHints(item, content.view, pattern));
      if (cursor?.row === index) {
        markItem = item;
        mark = ranges[searchOccurrenceIndex(cursor.occurrence, ranges.length)];
      }
      found.push(...ranges.filter((range) => range !== mark));
    }
    if (revealPending.current && markItem !== undefined) {
      revealPending.current = false;
      if (mark !== undefined) {
        revealInline(mark, markItem);
      }
      const top = container.getBoundingClientRect().top;
      const edges = (rect: DOMRect): ItemEdges => ({ top: rect.top - top, bottom: rect.bottom - top });
      const scroll = searchRevealScroll(
        edges(markItem.getBoundingClientRect()),
        mark === undefined ? undefined : edges(mark.getBoundingClientRect()),
        container.clientHeight,
      );
      if (scroll !== undefined) {
        container.scrollTop += scroll;
      }
    }
    return { matches: found, current: mark };
  };
  // What the rail slot's widget reads (UI-1250): the latest functions behind stable ones, so a scroll renders nothing.
  const latestRail = useRef({ topRow, scrollToRow });
  latestRail.current = { topRow, scrollToRow };
  const outline = transcriptOutline(state, rows);
  const railMatches = searching ? matches : NO_MATCHES;
  const railView = useMemo<TranscriptView>(
    () => ({
      threadId,
      outline,
      rows: rows.length,
      current,
      matches: railMatches,
      subscribe: (listener) => {
        scrollListeners.current.add(listener);
        return () => scrollListeners.current.delete(listener);
      },
      position: () => (containerRef.current === null ? undefined : scrollPosition(containerRef.current)),
      topRow: () => latestRail.current.topRow(),
      scrollToRow: (row, focus) => latestRail.current.scrollToRow(row, focus),
    }),
    [threadId, outline, rows.length, current, railMatches],
  );
  const highlighting = searching && pattern !== undefined;
  const repaint = useSearchHighlights(listRef, overlayRef, highlighting, searchMarks);
  // A render may change the cursor or the matches without changing the rows' DOM.
  useLayoutEffect(() => {
    repaint();
  });
  const closeSearch = () => {
    setSearching(false);
    revealPending.current = false;
  };

  return (
    <ImageViewer fallback={containerRef}>
      {searching && (
        <div className="omfp-transcript__search" data-testid="conversation-search">
          <SearchField
            label={strings.chat.search}
            value={query}
            onChange={setQuery}
            inputRef={searchInput}
            inputProps={{
              "data-testid": "conversation-search-input",
              onKeyDown: (event) => {
                if (event.key === "Escape") {
                  closeSearch();
                  if (current !== undefined) focusItem(current);
                  else containerRef.current?.focus();
                } else if (event.key === "Enter") {
                  visitMatch(
                    stepSearch(
                      cursor,
                      event.shiftKey ? -1 : 1,
                      matches,
                      cursor === undefined ? undefined : renderedOccurrences.current.get(cursor.row),
                    ),
                  );
                } else return;
                event.preventDefault();
                event.stopPropagation();
              },
            }}
          />
          <span role="status">
            {searchAt < 0 ? 0 : searchAt + 1} / {matches.length}
          </span>
          <Button
            onPress={() => {
              closeSearch();
              containerRef.current?.focus();
            }}
          >
            {strings.chat.closeSearch}
          </Button>
        </div>
      )}
      <div className="omfp-transcript-frame">
        <div
          ref={containerRef}
          className="omfp-transcript omfp-focus-inset"
          data-testid="transcript"
          data-thread-id={threadId}
          data-pinned={pin.pinned}
          role="log"
          aria-label={strings.chat.transcript}
          // biome-ignore lint/a11y/noNoninteractiveTabindex: the scroll container takes focus for keyboard scrolling (UI-092)
          tabIndex={0}
          {...{ [SCOPE_ATTRIBUTE]: "transcript" }}
          onScroll={(event) => {
            // Scroll events while restoring come from clamping, not from the user.
            if (restoring.current !== undefined) {
              return;
            }
            const container = event.currentTarget;
            const now = scrollPosition(container);
            const time = clock.now();
            const previous = lastPosition.current;
            if (pinned.current) {
              if (movedUpByUser(previous, now)) {
                if (programmatic.matchFollow(now.scrollTop, time)) {
                  // Stale async echo of an earlier follow write (e.g. iOS UIProcess UIScrollView sync): stay pinned
                  // and re-sync to the current bottom if the browser actually moved back to that earlier offset.
                  if (
                    !touchGuard.holding() &&
                    !holdingScrollbar.current &&
                    now.scrollHeight - now.scrollTop - now.clientHeight > 1
                  ) {
                    container.scrollTop = container.scrollHeight;
                    const synced = scrollPosition(container);
                    programmatic.recordFollow(synced.scrollTop, time);
                    intent.wrote(synced.scrollTop);
                    lastPosition.current = synced;
                    setFar(farFromBottom(synced));
                    intent.scrolled(synced, time);
                    for (const listener of scrollListeners.current) listener(synced, false);
                    return;
                  }
                  intent.wrote(now.scrollTop);
                  const byUser = intent.scrolled(now, time);
                  for (const listener of scrollListeners.current) listener(now, byUser);
                  return;
                }
                if (touchGuard.holding()) {
                  touchGuard.noteScrolledUp();
                }
              }
              dispatch({ type: "scroll", ...now, previous });
              lastPosition.current = nextScrollPosition(pinned.current, previous, now);
              if (!pinned.current) {
                savedLayoutTop.current = layoutScrollTop(container, virtualizer);
              }
            } else {
              const fromAdjust = programmatic.matchAdjust(now.scrollTop, time);
              if (fromAdjust) {
                lastPosition.current = now;
                dispatch({ type: "scroll", ...now, previous: now });
              } else {
                if (touchGuard.holding() && movedUpByUser(previous, now)) {
                  touchGuard.noteScrolledUp();
                }
                dispatch({ type: "scroll", ...now, previous, canRepin: touchGuard.canRepin(time) });
                lastPosition.current = nextScrollPosition(pinned.current, previous, now);
              }
              if (!pinned.current) {
                savedLayoutTop.current = layoutScrollTop(container, virtualizer);
              }
            }
            setFar(farFromBottom(now));
            // The rail slot hears every scroll and whether the user caused it: a follow, a restore, the jump to the
            // bottom or a clamp is not theirs.
            const byUser = intent.scrolled(now, time);
            for (const listener of scrollListeners.current) listener(now, byUser);
          }}
          onWheel={(event) => {
            // Ctrl with the wheel zooms the page and scrolls nothing (UI-283): the pin and the restore stay.
            if (!fromInside(event) || event.ctrlKey) {
              return;
            }
            userScrolls();
            if (event.deltaY < 0) {
              dispatch({ type: "userScrollUp" });
            }
          }}
          onKeyDown={onKeyDown}
          onPointerDown={(event) => {
            if (fromInside(event)) {
              restoring.current = undefined;
              programmatic.clearFollows();
              if (event.target === event.currentTarget) {
                touchGuard.clear();
                pressScrollbar();
              }
            }
          }}
          onTouchStart={(event) => {
            if (fromInside(event)) {
              restoring.current = undefined;
              programmatic.clearFollows();
              if (event.touches.length <= 1) {
                touch(event.target, event.touches[0]?.clientY);
              }
            }
          }}
        >
          {NAV.map(({ id, title }) => (
            <NavRegistration key={id} id={id} title={title} run={runNav} />
          ))}
          <div ref={contentRef} className="omfp-transcript__content">
            <div
              ref={listRef}
              className="omfp-transcript__list"
              style={{ height: virtualizer.getTotalSize(), position: "relative" }}
            >
              {virtualizer.getVirtualItems().map((virtual) => {
                const row = rows[virtual.index];
                const content = row === undefined ? undefined : rowContent(state, row);
                return row === undefined || content === undefined ? null : (
                  <div
                    key={virtual.key}
                    ref={virtualizer.measureElement}
                    data-index={virtual.index}
                    data-key={row.key}
                    data-omfp-message={row.kind.type === "message" ? row.kind.index : undefined}
                    data-testid="transcript-item"
                    aria-current={current === virtual.index ? true : undefined}
                    tabIndex={-1}
                    className="omfp-transcript__item omfp-focus-item"
                    style={{
                      position: "absolute",
                      top: 0,
                      left: 0,
                      width: "100%",
                      transform: `translateY(${virtual.start}px)`,
                    }}
                  >
                    <Row
                      threadId={threadId}
                      cardKey={`${threadId}/${row.key}`}
                      content={content}
                      forkIndex={canFork ? forkIndex(state, row) : undefined}
                      turn={turnOf(state, row)}
                      onFork={forkAt}
                      {...(row.kind.type === "message" && row.kind.day !== undefined
                        ? { day: row.kind.day, today }
                        : {})}
                    />
                  </div>
                );
              })}
              {highlighting && highlightRegistry() === undefined && (
                <div
                  ref={overlayRef}
                  className="omfp-transcript__marks"
                  data-testid="search-marks"
                  aria-hidden="true"
                />
              )}
            </div>
            {footer}
          </div>
        </div>
        <TranscriptViewScope value={railView}>
          <div className="omfp-transcript__rail" data-testid="transcript-rail">
            <ShellSlot slot="transcriptRail" />
          </div>
        </TranscriptViewScope>
        {!pin.pinned && far && (
          <IconButton
            className="omfp-transcript__jump"
            variant="secondary"
            size="md"
            label={strings.chat.jumpToBottom}
            icon={<Icon name="arrow-down" />}
            onPress={jumpToBottom}
            data-testid="jump-to-bottom"
          />
        )}
      </div>
    </ImageViewer>
  );
}

/**
 * Where `rows` show what `row` of an earlier list showed: under its key, else in the row that took its message in, the
 * last one starting at or before it (a strip of squares, UI-2132); `-1` when neither is there.
 */
function sameRow(rows: readonly TranscriptItem[], row: TranscriptItem | undefined): number {
  const index = rows.findIndex(({ key }) => key === row?.key);
  const kind = row?.kind;
  return index >= 0 || kind?.type !== "message"
    ? index
    : rows.findLastIndex((other) => other.kind.type === "message" && other.kind.index <= kind.index);
}

/**
 * Whether a transcript event came from its own DOM, not from a portal a row renders (an image's dialog, a menu), whose
 * events React still bubbles through the row: those never scroll the transcript.
 */
function fromInside(event: { currentTarget: EventTarget; target: EventTarget }): boolean {
  return (
    event.currentTarget instanceof Node && event.target instanceof Node && event.currentTarget.contains(event.target)
  );
}

/** Registers one transcript-scope navigation command while mounted. */
const NavRegistration = memo(function NavRegistration({
  id,
  title,
  run,
}: {
  id: NavCommand;
  title: string;
  run: (command: NavCommand) => void;
}) {
  useCommand({ id, title, scope: "transcript", run: () => run(id) });
  return null;
});

/** The transcript index of a user message's row, which offers "Fork from here" (UI-660); `undefined` for others. */
function forkIndex(state: ThreadState, row: TranscriptItem): number | undefined {
  return row.kind.type === "message" && state.transcript[row.kind.index]?.message.role === "user"
    ? row.kind.index
    : undefined;
}

/** The first line of a message's text, what its fork button names. */
function firstLine(view: MessageView): string {
  const block = view.blocks.find((candidate) => candidate.type === "text");
  const line = block?.type === "text" ? (block.text.trim().split("\n", 1)[0] ?? "") : "";
  return line.length > 80 ? `${line.slice(0, 79)}…` : line;
}

/** One row; renders again only when its content changes (a streaming delta changes the streaming row's only) or it
 * moves in its thread's conversation (`turn`, UI-922). */
const Row = memo(function Row({
  threadId,
  cardKey,
  content,
  forkIndex,
  turn,
  onFork,
  day,
  today,
}: {
  threadId: string;
  cardKey: string;
  content: RowContent;
  forkIndex: number | undefined;
  turn: Turn;
  onFork: (index: number) => void;
  /** The message's day mark, with the start of today to label it (UI-750). */
  day?: DayMark;
  today?: number;
}) {
  const separator = day === undefined || today === undefined ? undefined : daySeparator(day, today);
  const body = rowBody(threadId, cardKey, content, forkIndex, turn, onFork);
  return separator === undefined ? (
    body
  ) : (
    <>
      {/* biome-ignore lint/a11y/useSemanticElements: an `<hr>` cannot hold the visible day label (UI-750) */}
      <div className="omfp-day" role="separator" aria-label={separator.label} data-testid="day-separator">
        <time dateTime={separator.date}>{separator.label}</time>
      </div>
      {body}
    </>
  );
});

function rowBody(
  threadId: string,
  cardKey: string,
  content: RowContent,
  forkIndex: number | undefined,
  turn: Turn,
  onFork: (index: number) => void,
): ReactNode {
  switch (content.type) {
    case "message": {
      const actions =
        forkIndex === undefined ? undefined : (
          <Button
            size="sm"
            variant="quiet"
            icon={<Icon name="git-fork" />}
            aria-label={strings.shell.fork.actionLabel(firstLine(content.view))}
            data-testid="message-fork"
            onPress={() => onFork(forkIndex)}
          >
            {strings.shell.fork.action}
          </Button>
        );
      return (
        <MessageRow
          threadId={threadId}
          cardKey={cardKey}
          view={content.view}
          streaming={content.streaming}
          continues={content.continues}
          turn={turn}
          {...(actions === undefined ? {} : { actions })}
        />
      );
    }
    case "system":
      return <SystemRowView cardKey={cardKey} row={content.row} />;
    case "notice":
      return <NoticeRowView cardKey={cardKey} row={content.row} />;
  }
}
