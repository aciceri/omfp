/**
 * The frame on narrow and phone-sized frames (UI-200..UI-205) and the left column's splitter (UI-207): the strip the
 * left column folds into and the drawer it opens, the phone's bottom bar of areas, the `threads.toggle` and
 * `threads.collapse` commands with the buttons that hide the wide column and show it again (UI-985..UI-987), and the
 * visual viewport's height that keeps the composer above a phone's keyboard.
 */

import { Button, ModeButton, type StripItem, ThreadStrip, useMediaQuery, useWidthClass } from "@omfp/kit";
import { type ReactNode, type RefObject, useEffect, useLayoutEffect, useMemo, useState } from "react";
import { flushSync } from "react-dom";
import { THREADS_ATTRIBUTE } from "../keymap/handler.ts";
import { useVisibleThreadId } from "../sdk/actions.ts";
import {
  type CommandRegistry,
  DRAFT_THREAD,
  REVEAL_WIDGET,
  useCommand,
  useHost,
  useSnapshot,
  useThreadActions,
  useThreads,
  useWindowState,
} from "../sdk/index.ts";
import { MOBILE_AREA, SHOWN_VIEW, type ShownView } from "../sdk/keys.ts";
import { PhoneAreasScope, type ShellArea } from "../sdk/shell-controls.ts";
import { strings } from "../strings/index.ts";
import { SIDE_COLLAPSED, withSide } from "../view/side.ts";
import { LEFT_WIDTH, resizeLeft } from "../view/sizes.ts";
import { Resizer } from "../view/splitter.tsx";
import { threadMark } from "../vm/threads.ts";
import { CommandsSheet } from "./commands-sheet.tsx";
import {
  type Breakpoint,
  breakpointOf,
  COARSE_POINTER,
  collapsedOn,
  LEFT_COLLAPSED,
  LEFT_OPEN,
  SHORT_TOUCH_SCREEN,
  stripThreads,
  VIEW_COLUMNS,
  type WorkspaceView,
  withViewColumn,
} from "./responsive.ts";

const text = strings.shell.responsive;

/** `id` of the left column, which the strip's toggle controls. */
export const LEFT_COLUMN_ID = "omfp-left-column";

/** Marks the frame's own controls of the drawer (strip, bottom bar): a press there is not an outside click. */
const DRAWER_CONTROL = "data-omfp-drawer";

/** The root font size in px (`rem`). */
function remPx(): number {
  return Number.parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
}

/** Prefer the selected visible row; a collapsed or empty column still has a keyboard focus target. */
function focusColumn(column: HTMLElement | null): void {
  for (const selector of [
    '[data-remote-thread][aria-current="true"]:not(:disabled)',
    '[data-testid="thread-row"][aria-current="true"]',
    '[data-testid="thread-row"]',
    '[data-testid="workspace-collapse"]',
    '[data-testid="add-workspace"]',
  ]) {
    const target = column?.querySelector<HTMLElement>(selector);
    if (target?.checkVisibility()) {
      target.focus();
      return;
    }
  }
}
/**
 * The left column as a drawer (UI-201, UI-204): it closes when a thread or a draft is selected, when a widget is
 * revealed (it shows behind the drawer, UI-1072), on Escape, on a press in the frame outside it (overlays such as menus
 * and dialogs are not in the frame), and when the breakpoint changes. Opening moves the focus to the selected thread
 * (else the first row); closing with the focus inside returns it to the strip's toggle.
 */
export function useLeftDrawer(breakpoint: Breakpoint, aside: RefObject<HTMLElement | null>): void {
  const [open, setOpen] = useWindowState(LEFT_OPEN);
  const [, setArea] = useWindowState(MOBILE_AREA);
  const selected = useVisibleThreadId();
  const [draft] = useWindowState(DRAFT_THREAD);
  const [reveal] = useWindowState(REVEAL_WIDGET);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new selection (or draft) closes the drawer and shows the chat.
  useEffect(() => {
    setOpen(false);
    setArea("chat");
  }, [selected, draft, setOpen, setArea]);
  useEffect(() => {
    if (reveal !== undefined) {
      setOpen(false);
    }
  }, [reveal, setOpen]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new breakpoint closes the drawer.
  useEffect(() => setOpen(false), [breakpoint, setOpen]);
  const drawer = open && breakpoint !== "wide";
  useEffect(() => {
    const column = aside.current;
    if (!drawer || column === null) {
      return;
    }
    if (!column.contains(document.activeElement)) {
      focusColumn(column);
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpen(false);
      }
    };
    const onOutside = (event: Event) => {
      const target = event.target;
      if (
        target instanceof Element &&
        target.closest(".omfp-app") !== null &&
        !column.contains(target) &&
        target.closest(`[${DRAWER_CONTROL}]`) === null
      ) {
        setOpen(false);
      }
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onOutside, true);
    document.addEventListener("focusin", onOutside);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onOutside, true);
      document.removeEventListener("focusin", onOutside);
      if (column.contains(document.activeElement)) {
        document.querySelector<HTMLElement>('[data-testid="left-toggle"]')?.focus();
      }
    };
  }, [drawer, aside, setOpen]);
}

/**
 * The left column's commands. `threads.toggle` (Space t) focuses the wide column, shown first if it was collapsed
 * (UI-987), or toggles the narrow drawer and focuses its selected row (UI-201). `threads.collapse` (Space b) hides
 * the wide column or shows it again (UI-985); narrow and phone frames have nothing to collapse.
 */
export function LeftColumnCommands({ breakpoint }: { breakpoint: Breakpoint }): ReactNode {
  const [, setOpen] = useWindowState(LEFT_OPEN);
  const collapsed = useLeftCollapsed();
  const setCollapsed = useSetCollapsed();
  const reveal = useRevealColumn(breakpoint);
  useCommand({
    id: "threads.toggle",
    title: strings.shell.commands.toggleThreads,
    run: () => {
      if (breakpoint !== "wide") {
        setOpen((open) => !open);
        return;
      }
      reveal();
      focusColumn(document.getElementById(LEFT_COLUMN_ID));
    },
  });
  useCommand({
    id: "threads.collapse",
    title: strings.shell.commands.collapseThreads,
    enabled: () => breakpoint === "wide",
    run: () => setCollapsed(!collapsed),
  });
  return null;
}

/**
 * Shows the wide column at once when it is collapsed, or the drawer of a narrower frame, so a command can focus inside
 * it: `threads.toggle` and the
 * column's `workspace.new` (UI-987).
 */
export function useRevealColumn(breakpoint: Breakpoint): () => void {
  const collapsed = useLeftCollapsed();
  const setCollapsed = useSetCollapsed();
  const [, setOpen] = useWindowState(LEFT_OPEN);
  return () => {
    if (breakpoint !== "wide") {
      flushSync(() => setOpen(true));
    } else if (collapsed) {
      setCollapsed(false);
    }
  };
}

/** The commands of the shared sidebar an imported conversation passes on (UI-1735), from its keys and its `:` line. */
export const SIDEBAR_COMMANDS: readonly string[] = [
  "threads.toggle",
  "threads.collapse",
  "workspace.new",
  "thread.next",
  "thread.prev",
  "thread.first",
  "thread.last",
  "thread.halfDown",
  "thread.halfUp",
];

/** Offers {@link SIDEBAR_COMMANDS} on a peer's `:` line and commands sheet, where the sidebar itself does. */
export function PeerSidebarCommands({ sidebar }: { sidebar: CommandRegistry }): ReactNode {
  const { commands } = useHost();
  useEffect(() => {
    const removals = sidebar
      .list()
      .filter(({ id, scope }) => scope === undefined && SIDEBAR_COMMANDS.includes(id))
      .map(({ id, title, aliases }) =>
        commands.register({
          id,
          title,
          ...(aliases === undefined ? {} : { aliases }),
          enabled: () => sidebar.resolve(id) !== undefined,
          run: (args) => void sidebar.run(id, args),
        }),
      );
    return () => {
      for (const remove of removals) remove();
    };
  }, [commands, sidebar]);
  return null;
}

const COLLAPSE_BUTTON = "left-collapse";
const EXPAND_BUTTON = "left-expand";

/** The workspace's view the frame shows, once that workspace's views arrived (UI-372). */
function workspaceView(shown: ShownView | undefined): WorkspaceView | undefined {
  return shown?.ready === true && shown.workspaceId !== undefined
    ? { workspaceId: shown.workspaceId, viewId: shown.viewId }
    : undefined;
}

/** Whether the wide column is collapsed on the view the frame shows: as last chosen there, else as last chosen in the
 * window (UI-985, UI-224). */
export function useLeftCollapsed(): boolean {
  const [fallback] = useWindowState(LEFT_COLLAPSED);
  const [columns] = useWindowState(VIEW_COLUMNS);
  const [shown] = useWindowState(SHOWN_VIEW);
  return collapsedOn(columns, fallback, workspaceView(shown));
}

/**
 * Collapses the wide column or shows it again on the view the frame shows and as the window's last choice (UI-224),
 * rendered at once so the focus can move: from inside the column to the mode line's Show threads, from that button to
 * the column's Hide threads (UI-985, UI-986). The views' states are added to the stored ones, which other windows may
 * have changed since this one read them.
 */
function useSetCollapsed(): (collapse: boolean) => void {
  const host = useHost();
  return (collapse) => {
    const from = collapse
      ? document.getElementById(LEFT_COLUMN_ID)
      : document.querySelector(`[data-testid="${EXPAND_BUTTON}"]`);
    const moveFocus = from?.contains(document.activeElement) ?? false;
    const shown = workspaceView(host.window.get(SHOWN_VIEW));
    flushSync(() => {
      host.window.set(LEFT_COLLAPSED, collapse);
      if (shown !== undefined) {
        host.window.set(VIEW_COLUMNS, (columns) =>
          withViewColumn(host.window.stored(VIEW_COLUMNS) ?? columns, shown, collapse),
        );
      }
    });
    if (moveFocus) {
      document.querySelector<HTMLElement>(`[data-testid="${collapse ? EXPAND_BUTTON : COLLAPSE_BUTTON}"]`)?.focus();
    }
  };
}

/** Hide threads, at the start of the wide column's foot, where Show threads takes its place on the mode line once
 * the column is collapsed (UI-985, UI-986). */
export function HideThreadsButton(): ReactNode {
  const setCollapsed = useSetCollapsed();
  return (
    <ModeButton
      label={text.hideThreads}
      icon="panel-left-close"
      aria-controls={LEFT_COLUMN_ID}
      data-testid={COLLAPSE_BUTTON}
      onPress={() => setCollapsed(true)}
    />
  );
}

/** The running daemon's version at the end of the wide column's foot, omp's beside it in the tooltip (UI-985). */
export function DaemonVersion(): ReactNode {
  const hello = useSnapshot((snapshot) =>
    snapshot.connection.kind === "connected" ? snapshot.connection.hello : undefined,
  );
  return hello === undefined ? null : (
    <span className="omfp-frame__version" title={text.versions(hello.daemon, hello.omp)} data-testid="daemon-version">
      {text.version(hello.daemon)}
    </span>
  );
}

/** Whether a Show threads button just removed had the focus. */
let expandFocus = false;

/**
 * Show threads, at the mode line's start while the wide column is collapsed (UI-986). It stands for the column, so
 * its focus (where collapsing the column from inside it leaves the focus) keeps the window in Threads mode (UI-095).
 */
export function ShowThreadsButton(): ReactNode {
  const setCollapsed = useSetCollapsed();
  // A peer lost or back swaps this button for another in the same commit: the focus moves along (UI-1735).
  useLayoutEffect(() => {
    if (expandFocus) {
      document.querySelector<HTMLElement>(`[data-testid="${EXPAND_BUTTON}"]`)?.focus();
    }
    return () => {
      expandFocus = document.activeElement?.matches(`[data-testid="${EXPAND_BUTTON}"]`) ?? false;
      queueMicrotask(() => {
        expandFocus = false;
      });
    };
  }, []);
  return (
    <ModeButton
      {...{ [THREADS_ATTRIBUTE]: "" }}
      label={text.showThreads}
      icon="panel-left-open"
      aria-controls={LEFT_COLUMN_ID}
      data-testid={EXPAND_BUTTON}
      onPress={() => setCollapsed(false)}
    />
  );
}

/** Hide panel / Show panel, at the mode line's end while the view has a side panel `panel` ({@link sideKey}), outside
 * a phone (UI-1001). */
export function SidePanelButton({ panel }: { panel: string }): ReactNode {
  const [collapsed, setCollapsed] = useWindowState(SIDE_COLLAPSED);
  const hidden = collapsed.includes(panel);
  return (
    <ModeButton
      label={hidden ? text.showPanel : text.hidePanel}
      icon={hidden ? "panel-right-open" : "panel-right-close"}
      data-testid="side-toggle"
      data-collapsed={hidden || undefined}
      onPress={() => setCollapsed((list) => withSide(list, panel, !hidden))}
    />
  );
}

/** The strip of a narrow frame (UI-201): brand, toggle, and the threads needing the user or running. */
export function LeftStrip(): ReactNode {
  const [open, setOpen] = useWindowState(LEFT_OPEN);
  const selected = useVisibleThreadId();
  const { select } = useThreadActions();
  const threads = useThreads();
  const items = useMemo(
    (): StripItem[] =>
      stripThreads([...threads.values()]).map((thread) => ({
        id: thread.id,
        title: thread.title,
        state: threadMark(thread.status),
        selected: thread.id === selected,
      })),
    [threads, selected],
  );
  return (
    <ThreadStrip
      {...{ [DRAWER_CONTROL]: "", [THREADS_ATTRIBUTE]: "" }}
      aria-label={text.strip}
      data-testid="left-strip"
      open={open}
      onToggle={() => setOpen(!open)}
      toggleLabel={open ? text.hideThreads : text.showThreads}
      controls={LEFT_COLUMN_ID}
      threads={items}
      onSelect={select}
    />
  );
}

/** The phone's way to the threads under an unreachable peer (UI-1735): core only, since a bar's widget may not load
 * while disconnected, and without commands, which would act on the hidden local conversation. */
export function PhoneThreadsButton(): ReactNode {
  const [open, setOpen] = useWindowState(LEFT_OPEN);
  return (
    <Button
      {...{ [DRAWER_CONTROL]: "", [THREADS_ATTRIBUTE]: "" }}
      aria-controls={LEFT_COLUMN_ID}
      data-testid="phone-threads"
      onPress={() => setOpen(!open)}
    >
      {open ? text.hideThreads : text.showThreads}
    </Button>
  );
}

export interface ThreadsDrawer {
  readonly open: boolean;
  readonly setOpen: (open: boolean) => void;
}

/**
 * The phone's bottom bar controls (UI-204, UI-460). The slot draws the buttons; the frame owns available areas,
 * drawer state and the commands sheet. A view's standalone app (UI-1009) has no Threads.
 */
export function PhoneBar({
  side,
  threads,
  drawer,
  children,
}: {
  side: boolean;
  threads: boolean;
  /** The drawer of the frame around a peer's (UI-1735); this window state's own by default. */
  drawer?: ThreadsDrawer | undefined;
  children: ReactNode;
}): ReactNode {
  const own = useWindowState(LEFT_OPEN);
  const [open, setOpen] = drawer === undefined ? own : [drawer.open, drawer.setOpen];
  const [area, setArea] = useWindowState(MOBILE_AREA);
  const [commands, setCommands] = useState(false);
  const areas: ShellArea[] = threads ? ["threads", "chat"] : ["chat"];
  if (side) areas.push("side");
  const select = (id: ShellArea) => {
    if (!areas.includes(id)) return;
    if (id === "threads") {
      setOpen(true);
    } else {
      setOpen(false);
      setArea(id);
    }
  };
  return (
    <PhoneAreasScope
      value={{
        areas,
        selected: open && threads ? "threads" : side ? area : "chat",
        select,
        openCommands: () => setCommands(true),
      }}
    >
      <div {...{ [DRAWER_CONTROL]: "" }}>{children}</div>
      {commands && <CommandsSheet onClose={() => setCommands(false)} />}
    </PhoneAreasScope>
  );
}

/** The width of the frame (the column's parent) in `rem`; 0 before layout. */
function frameRemOf(aside: HTMLElement | null): number {
  const shell = aside?.parentElement;
  return shell === null || shell === undefined ? 0 : shell.getBoundingClientRect().width / remPx();
}

/** Sets the column's width (`undefined`: the stylesheet's default, from `--omfp-side-w` up to 26rem, UI-486). */
function showWidth(aside: HTMLElement | null, rem: number | undefined): void {
  aside?.style.setProperty("flex-basis", rem === undefined ? "" : `${rem}rem`);
}

/**
 * The splitter between the left column and the view (UI-207): drags, arrow keys (5 % of the frame) and double click
 * (back to the default width) set this window's width of the column, which only it applies to the column: a drag moves
 * the column directly, without rendering the frame, and writes the width once released. Without a width of its own
 * the column moves from the width it shows.
 */
export function LeftSplitter({ aside }: { aside: RefObject<HTMLElement | null> }): ReactNode {
  const [width, setWidth] = useWindowState(LEFT_WIDTH);
  const current = width ?? (aside.current?.getBoundingClientRect().width ?? 0) / remPx();
  const [frameRem, setFrameRem] = useState(0);
  useLayoutEffect(() => {
    const column = aside.current;
    showWidth(column, width);
    setFrameRem(frameRemOf(column));
    return () => showWidth(column, undefined);
  }, [aside, width]);
  return (
    <Resizer
      orientation="vertical"
      label={text.leftSplitter}
      value={frameRem > 0 ? (current / frameRem) * 100 : 0}
      data-testid="left-splitter"
      onPreview={(delta) =>
        showWidth(aside.current, delta === undefined ? width : resizeLeft(current, delta, frameRemOf(aside.current)))
      }
      onResize={(delta) => setWidth(resizeLeft(current, delta, frameRemOf(aside.current)))}
      onReset={() => setWidth(undefined)}
    />
  );
}

/** The frame's breakpoint: its own width's (UI-200), `mobile` on a short touch screen (UI-414), both followed live. */
export function useFrameBreakpoint(app: RefObject<Element | null>): Breakpoint {
  const byWidth = useWidthClass(app, breakpointOf);
  const shortTouch = useMediaQuery(SHORT_TOUCH_SCREEN);
  return shortTouch ? "mobile" : byWidth;
}

/**
 * On a phone or any touch screen, the app is as tall as the visual viewport (`--vvh` on `<html>`, a runtime value, not
 * a theme token), so the composer stays above the on-screen keyboard (UI-205, UI-414); elsewhere it fills the window.
 */
export function useVisualViewport(breakpoint: Breakpoint): void {
  const follow = useMediaQuery(COARSE_POINTER) || breakpoint === "mobile";
  useEffect(() => {
    const viewport = window.visualViewport;
    const root = document.documentElement;
    if (!follow || viewport === null || viewport === undefined) {
      return;
    }
    const update = () => root.style.setProperty("--vvh", `${viewport.height}px`);
    update();
    viewport.addEventListener("resize", update);
    return () => {
      viewport.removeEventListener("resize", update);
      root.style.removeProperty("--vvh");
    };
  }, [follow]);
}
