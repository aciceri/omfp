/**
 * What the window tells the daemon about itself for agents (UI-1160, UI-351, PRT-122), with its widget report: the
 * selected thread, whether it has the focus, its views after the workspace's views manifest, the window modules and
 * their transforms (where each comes from, the widgets of its layout, whether live changes made it differ from what the
 * init files declare and the tabs this window closed in it, PRT-511), the view it shows, and the commands init files
 * and workspace or user widgets registered beyond the built-ins, with their keys, and in `omfp desktop` the native
 * window the shell gave the page as `window.omfpDesktop` (UI-1232, PRT-460), again whenever the shell retitles it.
 * Agents read it with `windows.state`. The page's own `<title>` names what it shows (UI-1230), which the desktop shell
 * puts in its native window's title (UI-1231).
 */

import type { DesktopWindow, ViewSource, WindowCommand, WindowReport, WindowView } from "@omfp/protocol";
import { useEffect, useState, useSyncExternalStore } from "react";
import type { Binding } from "../keymap/keymap.ts";
import { paletteCatalog } from "../keymap/palette.ts";
import { type Command, useHost, useWindowState } from "../sdk/index.ts";
import { HIDDEN_TABS } from "../sdk/keys.ts";
import { type DeclaredSource, declaredTree, hiddenStill } from "../view/edit.ts";
import { widgetsIn } from "../view/layout.ts";
import { BUILTIN_VIEW, type ResolvedView, type Views } from "../view/views.ts";
import { type HiddenTabs, hiddenIn, hiddenKey, NO_HIDDEN_TABS } from "../vm/hidden-tabs.ts";

/** The widget references of `tree`, each once, in layout order. */
export const widgetsOf = widgetsIn;

/** Where a view of the switcher comes from (UI-1160). */
export function viewSource(view: ResolvedView): ViewSource {
  if (view === BUILTIN_VIEW) {
    return "builtin";
  }
  switch (view.init) {
    case "user":
      return "user_init";
    case "workspace":
      return "workspace_init";
    default:
      return "manifest";
  }
}

/**
 * The native window `page` is shown in (UI-1232): the `omfpDesktop` the desktop shell's script gives its page, `null`
 * in a browser or when malformed.
 */
export function desktopWindow(page: object): DesktopWindow | null {
  const given = (page as { omfpDesktop?: unknown }).omfpDesktop;
  if (typeof given !== "object" || given === null) {
    return null;
  }
  const { host, pid, title } = given as Record<string, unknown>;
  if (typeof host !== "string" || typeof pid !== "number" || typeof title !== "string") {
    return null;
  }
  return { host, pid, title };
}

/** The event the desktop shell's script fires on the page once it changed `window.omfpDesktop` (UI-1232). */
export const DESKTOP_CHANGED = "omfp-desktop-changed";

/**
 * Calls `changed` with the native window `page` is shown in ({@link desktopWindow}) each time the desktop shell
 * retitles it (UI-1232); returns what stops it.
 */
export function followDesktopWindow(
  page: EventTarget & object,
  changed: (desktop: DesktopWindow | null) => void,
): () => void {
  const listener = () => changed(desktopWindow(page));
  page.addEventListener(DESKTOP_CHANGED, listener);
  return () => page.removeEventListener(DESKTOP_CHANGED, listener);
}

/** The brand the page's title ends with (UI-1230). */
const TITLE_SUFFIX = " — omfp";

/**
 * The page's `<title>` (UI-1230): the selected thread's title, else the title of the view shown, then ` — omfp`; `omfp`
 * when neither is there.
 */
export function documentTitle(thread: string | undefined, view: string | undefined): string {
  const shown = [thread, view].map((title) => title?.trim() ?? "").find((title) => title !== "");
  return shown === undefined ? "omfp" : `${shown}${TITLE_SUFFIX}`;
}

/** Keeps the page's `<title>` on what the window shows (UI-1230). */
export function useDocumentTitle(thread: string | undefined, view: string | undefined): void {
  const title = documentTitle(thread, view);
  useEffect(() => {
    document.title = title;
  }, [title]);
}

/** What the window state is made of. */
export interface WindowStateInput {
  readonly workspaceId: string | undefined;
  readonly threadId: string | undefined;
  /** The window is an autonomous workspace app; it has no conversational selection. */
  readonly standalone?: boolean;
  readonly focused: boolean;
  /** The modus the window is in (UI-1883); none by default. */
  readonly modus?: string | undefined;
  /** The window's views (after the init files). */
  readonly views: Views;
  /** The view of the switcher the window shows. */
  readonly shown: ResolvedView | undefined;
  readonly commands: readonly Command[];
  /** The window's effective bindings. */
  readonly bindings: readonly Binding[];
  /** The native desktop window showing it ({@link desktopWindow}); left out of the report when absent. */
  readonly desktop?: DesktopWindow | null;
  /** The ids of the views with live changes (UI-1133); none by default. */
  readonly live?: readonly string[] | undefined;
  /** The declared tabs this window closed (UI-1130); none by default. */
  readonly hidden?: HiddenTabs;
  /** The views topic's manifest and declared manifest (PRT-510): a closed tab counts while its node is still what they
   * declare there; without them no tab counts as closed. */
  readonly source?: DeclaredSource | undefined;
}

function windowView(
  view: ResolvedView,
  workspaceId: string,
  live: readonly string[],
  hidden: HiddenTabs,
  source: DeclaredSource | undefined,
): WindowView {
  const declared = source === undefined || view.init !== undefined ? undefined : declaredTree(source, view.id);
  const closed = hiddenStill(hiddenIn(hidden, hiddenKey(workspaceId, view.id)), view.tree, declared).map(
    (tab) => tab.title,
  );
  return {
    id: view.id,
    title: view.title,
    source: viewSource(view),
    widgets: widgetsOf(view.tree),
    ...(live.includes(view.id) ? { live: true } : {}),
    ...(closed.length === 0 ? {} : { hiddenTabs: closed }),
  };
}

function windowCommand(command: Command, bindings: readonly Binding[]): WindowCommand {
  return {
    id: command.id,
    title: command.title,
    aliases: [...(command.aliases ?? [])],
    source: command.init === "user" ? "user_init" : command.init === "workspace" ? "workspace_init" : "widget",
    widget: command.widget ?? null,
    enabled: command.enabled?.() ?? true,
    bindings: bindings
      .filter((binding) => binding.command === command.id)
      .map(({ mode, keys, args }) => ({ mode, keys, args: [...(args ?? [])] })),
  };
}

/** The window state (PRT-122): without a workspace, no views. */
export function windowReport(input: WindowStateInput): WindowReport {
  const { workspaceId, threadId, focused, views, shown } = input;
  const commands = input.commands
    .filter((command) => command.init !== undefined || command.widget !== undefined)
    .map((command) => windowCommand(command, input.bindings));
  const desktop = {
    modus: input.modus ?? null,
    ...(input.desktop === undefined ? {} : { desktop: input.desktop }),
  };
  const context = input.standalone ? { context: "workspace" as const, threadId: null } : { threadId: threadId ?? null };
  if (workspaceId === undefined) {
    return {
      ...context,
      focused,
      activeView: null,
      defaultView: null,
      views: [],
      commands,
      ...desktop,
    };
  }
  return {
    ...context,
    focused,
    activeView: shown?.id ?? null,
    ...(input.commands.length && { palette: paletteCatalog(input.commands, input.bindings) }),
    defaultView: views.defaultId,
    views: views.views.map((view) =>
      windowView(view, workspaceId, input.live ?? [], input.hidden ?? NO_HIDDEN_TABS, input.source),
    ),
    commands,
    ...desktop,
  };
}

/** Whether the window has the focus, live: `hasFocus` read again on every focus change of the window. */
export function useWindowFocus(hasFocus: () => boolean): boolean {
  return useSyncExternalStore((changed) => {
    window.addEventListener("focus", changed);
    window.addEventListener("blur", changed);
    return () => {
      window.removeEventListener("focus", changed);
      window.removeEventListener("blur", changed);
    };
  }, hasFocus);
}

/** Sends the window state with the window's reports (UI-1160, UI-351) whenever it or the registered commands change. */
export function useWindowStateReport(input: Omit<WindowStateInput, "commands" | "desktop">): void {
  const { reports, commands } = useHost();
  const [desktop, setDesktop] = useState(() => desktopWindow(window));
  useEffect(() => followDesktopWindow(window, setDesktop), []);
  const [registered, setRegistered] = useState(() => commands.list());
  useEffect(() => {
    setRegistered(commands.list());
    return commands.subscribe(() => setRegistered(commands.list()));
  }, [commands]);
  const [hidden] = useWindowState(HIDDEN_TABS);
  const { workspaceId, threadId, focused, views, shown, bindings, live, source, standalone, modus } = input;
  useEffect(() => {
    reports.setWindow(
      windowReport({
        workspaceId,
        threadId,
        ...(standalone === undefined ? {} : { standalone }),
        focused,
        modus,
        views,
        shown,
        bindings,
        live,
        hidden,
        source,
        commands: registered,
        desktop,
      }),
    );
  }, [
    reports,
    workspaceId,
    threadId,
    focused,
    modus,
    views,
    shown,
    bindings,
    live,
    hidden,
    source,
    registered,
    desktop,
    standalone,
  ]);
}
