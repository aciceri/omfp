/**
 * The thin frame around the view (docs/specs/08-agent-control.md): connection banner (UI-003), the shell's slots a
 * flavor or workspace fills (UI-905: the left column of workspaces and threads, UI-100, the view tabs of the mode line,
 * UI-301, the phone's area bar, UI-204), the view of the current workspace with its error banner (UI-100..102,
 * AGT-011) or, while pi has no usable model, the first run's welcome (UI-500), the keymap, `:` command line (UI-095),
 * which-key panel (UI-320) and help panel (UI-198), the runtime errors of init files reported to the daemon (UI-304),
 * the window's state for agents and their requests to it (UI-1160, UI-351, UI-352, UI-1210), the safety net for pending
 * interactions (AGT-015), floating panels (UI-230), notices and notifications (UI-096, UI-192), the live region (UI-092), dialogs,
 * the files the agent opens (DMN-060), and theme/density on `<html>` (UI-091, UI-094). Everything else is a widget of
 * the view. With no slot filled (no flavor loaded) the window is the view, the mode line and the `:` line.
 */

import { Button } from "@omfp/kit";
import {
  type FileErrorReport,
  INDEX_TOPIC,
  type Settings,
  type SettingsView,
  type ViewsState,
  viewsTopic,
} from "@omfp/protocol";
import {
  Activity,
  type ReactNode,
  type RefObject,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { createKeyHandler, inPeer, THREADS_ATTRIBUTE } from "../keymap/handler.ts";
import { type Binding, CORE_BINDINGS } from "../keymap/keymap.ts";
import { globalKeyTimers, type KeyTimers, WhichKeyState } from "../keymap/which-key.ts";
import { useBindings } from "../keymap/workspace.tsx";
import { useShownView } from "../sdk/active-view.ts";
import { CardWidgetScope } from "../sdk/card.tsx";
import {
  type CommandRegistry,
  chooseView,
  EDITOR_MODE,
  FRAME_LAYOUT,
  OmfpProvider,
  type ReportTimers,
  SELECTED_THREAD,
  useActiveView,
  useConnection,
  useCurrentWorkspaceId,
  useHost,
  useSettings,
  useSnapshot,
  useThreadSummary,
  useViewChoicesUpkeep,
  useViews,
  useWindowState,
} from "../sdk/index.ts";
import { MOBILE_AREA, WORKSPACE_APP } from "../sdk/keys.ts";
import { APP_VIEW, LAUNCHING } from "../sdk/launch.ts";
import { indexLive } from "../sdk/launch-cache.ts";
import { type ShellViews, ShellViewsScope } from "../sdk/shell-controls.ts";
import { type ShellSlotProps, ShellSlotScope } from "../sdk/shell-slot.tsx";
import { strings } from "../strings/index.ts";
import { useAppearance, useUserTheme } from "../theme/theme.ts";
import { CardWidgetView, WidgetRegistryScope } from "../view/card.tsx";
import { liveViewIds } from "../view/edit.ts";
import { keepViews, NO_KEPT_VIEWS } from "../view/kept.ts";
import { chatCell, containsWidget, hasMainSlot, widgetsIn } from "../view/layout.ts";
import { offlineWidgetBase } from "../view/offline-widget.ts";
import { BUILTIN_WIDGETS, INTERACTION_WIDGETS } from "../view/registry.ts";
import { ViewRenderer } from "../view/render.tsx";
import { resolveWidget, type WidgetRegistry } from "../view/resolve.ts";
import { hasSideSlot, sideKey } from "../view/side.ts";
import { WidgetBoundary, WidgetSlot } from "../view/slot.tsx";
import { type ResolvedView, resolveViews, shellSlot, type Views, withInitPanels } from "../view/views.ts";
import { displayTitle } from "../vm/threads.ts";
import { InteractionsWidget } from "../widgets/chat/index.ts";
import { ThreadsWidget } from "../widgets/threads/index.ts";
import { AgentFiles } from "./agent-files.tsx";
import { AgentNotices } from "./agent-notices.tsx";
import { CommandLine } from "./command-line.tsx";
import { GlobalCommands } from "./commands.tsx";
import { ContextMenuLayer } from "./context-menu.tsx";
import { Describe } from "./describe.tsx";
import { CloseThreadDialog, DeleteWorkspaceDialog, ResetViewsDialog } from "./dialogs.tsx";
import { FilePickerLine } from "./file-picker.tsx";
import { FloatingFile } from "./floating-file.tsx";
import { FloatingWidgets, RevealedWidget } from "./floating-widgets.tsx";
import { GuestMediaDialog } from "./guest-media.tsx";
import { Help } from "./help.tsx";
import { InitErrors, InitLoader, useInit } from "./init.tsx";
import { useAddWidget, widgetReferences } from "./layout.tsx";
import { Login } from "./login.tsx";
import { Messages } from "./messages.tsx";
import { RemoteNotice, StandaloneCommandLine, useMode, WindowModeLine } from "./mode-line.tsx";
import type { NotificationPort } from "./notifications.ts";
import { Notifier } from "./notifier.tsx";
import { OpenedUrls } from "./opened-urls.tsx";
import { PaneCommands } from "./pane-commands.tsx";
import type { PeerSessions } from "./peer-actions.ts";
import type { PushBrowser } from "./push.ts";
import { PushCommand } from "./push-command.tsx";
import { type OpenPeer, peerNotifications, RemotePanel, useRemoteWorkspaces } from "./remote.tsx";
import { LEFT_OPEN } from "./responsive.ts";
import {
  DaemonVersion,
  HideThreadsButton,
  LEFT_COLUMN_ID,
  LeftColumnCommands,
  LeftSplitter,
  LeftStrip,
  PeerSidebarCommands,
  PhoneBar,
  PhoneThreadsButton,
  ShowThreadsButton,
  SIDEBAR_COMMANDS,
  SidePanelButton,
  type ThreadsDrawer,
  useFrameBreakpoint,
  useLeftCollapsed,
  useLeftDrawer,
  useRevealColumn,
  useVisualViewport,
} from "./responsive.tsx";
import { ConnectionBanner, StatusLiveRegion, Toasts } from "./status.tsx";
import { ThreadPicker } from "./thread-picker.tsx";
import { ViewAppCommand } from "./view-app.tsx";
import { ViewPicker } from "./view-picker.tsx";
import { useWelcome, Welcome } from "./welcome.tsx";
import { WhichKey } from "./which-key.tsx";
import { WindowRequests } from "./window-requests.tsx";
import { useDocumentTitle, useWindowFocus, useWindowStateReport } from "./window-state.ts";
import { WorkspaceFilePicker } from "./workspace-file-picker.tsx";

/** The threads column's widget, for the `left` slot. */
const THREADS_REFERENCE = "omfp:threads";
/** A shell slot's widget takes no props. */
const NO_PROPS = {};

export interface FrameProps {
  readonly openPeer?: OpenPeer;
  /** A native peer uses the outer document's theme, user keymap and sidebar. */
  readonly peer?: {
    offline: boolean;
    sidebar: CommandRegistry;
    keymap: Settings["keymap"];
    user: ReturnType<typeof useInit>["bindings"]["user"];
    /** The outer frame's controls of the shared sidebar (UI-1735). */
    showThreads: ReactNode;
    drawer: ThreadsDrawer | undefined;
    /** The phone bar's buttons, always the outer window's: a peer's own could fail to load or leave out Threads. */
    phoneBar: ReactNode;
    /** Whether those buttons choose the phone's areas; without them its cells are tabs (UI-1734). */
    phoneAreas: boolean;
    /** Where the bar goes unless the window is wide: outside the shell, which the open drawer covers. */
    barHost: HTMLElement | null;
  };
  /** Built-in widgets by reference; {@link BUILTIN_WIDGETS} by default. */
  readonly registry?: WidgetRegistry;
  /** The defaults the daemon's keymap entries (`Settings.keymap`) apply to; {@link CORE_BINDINGS} by default. */
  readonly bindings?: readonly Binding[];
  /** Clock of key sequences; `performance.now` by default. */
  readonly now?: () => number;
  /** Timers of the which-key panel's delay (UI-321); the global timers by default. */
  readonly keyTimers?: KeyTimers;
  /** The Notification API; none by default (main.tsx passes the browser's). */
  readonly notifications?: NotificationPort;
  /** The browser's Web Push (UI-1015); none by default (main.tsx passes it in browsers). */
  readonly push?: PushBrowser;
  readonly hasFocus?: () => boolean;
  readonly focusWindow?: () => void;
  /** Timers of the out-of-sight widget checks agents ask for (UI-1210); the global timers by default. */
  readonly checkTimers?: ReportTimers;
}

const performanceNow = () => performance.now();
const documentHasFocus = () => document.hasFocus();
const focusThisWindow = () => window.focus();

export function Frame({
  openPeer,
  peer,
  registry = BUILTIN_WIDGETS,
  bindings: defaults = CORE_BINDINGS,
  now = performanceNow,
  keyTimers = globalKeyTimers,
  notifications,
  push,
  hasFocus = documentHasFocus,
  focusWindow = focusThisWindow,
  checkTimers,
}: FrameProps): ReactNode {
  const host = useHost();
  const [workspaceApp] = useWindowState(WORKSPACE_APP);
  const standalone = workspaceApp !== undefined;
  const workspaceId = useCurrentWorkspaceId();
  const state = useViews(workspaceId);
  const cached = useCachedChrome(workspaceId, state);
  useWindowReports(workspaceId);
  const manifest = (state ?? cached)?.manifest;
  // The shell's slots (UI-905): the workspace's (`ctx.shell.slot`), else the user's init file's (a flavor's,
  // `Settings.shell`), so they show before any workspace exists; an empty slot leaves its part out.
  const settings = useSettings();
  const slotOf = (slot: string) => shellSlot(manifest, slot) ?? settings.shell?.[slot] ?? undefined;
  const leftSlot = peer ? undefined : slotOf("left");
  const {
    imports,
    current: remote,
    sessions,
  } = useRemoteWorkspaces(!standalone && leftSlot === THREADS_REFERENCE, openPeer);
  const peerPort = useMemo(
    () => (remote && notifications ? peerNotifications(notifications, remote, host, focusWindow) : undefined),
    [remote, notifications, host, focusWindow],
  );
  const mainSlot = standalone ? undefined : slotOf("main");
  const modeLineSlot = slotOf("modeLine");
  const phoneBarSlot = slotOf("phoneBar");
  // What the init files add to this window: the views they use or transform (for the manifest they read), panels,
  // bindings over every keymap (UI-261, UI-267).
  const init = useInit();
  // Before the workspace's views arrive, the user's default view stands in (`Settings.views`, a flavor's): the daemon
  // serves it to a workspace whose host is loading, so the layout is not swapped, nor the chat remounted, on arrival.
  const standIn = settings.views?.default;
  const arrived = state !== undefined || cached !== undefined;
  const views = useMemo(() => {
    const own = arrived ? resolveViews(manifest) : standInViews(standIn);
    const used = init.views !== undefined && init.views.manifest === manifest ? init.views.views : undefined;
    return withInitPanels(used === undefined ? own : { ...used, error: own.error }, init.panels);
  }, [arrived, manifest, standIn, init]);
  // The views live changes made different from what the init files declare (UI-1133).
  const declared = state?.declared;
  const liveManifest = state?.manifest;
  const source = useMemo(() => ({ manifest: liveManifest, declared }), [liveManifest, declared]);
  const live = useMemo(() => liveViewIds(source), [source]);
  // The selected thread's (else the draft thread's) view, else the default (UI-367).
  useViewChoicesUpkeep();
  const viewIds = views.views.map((candidate) => candidate.id);
  const active = useActiveView(viewIds);
  const view = standalone
    ? arrived && workspaceId !== undefined && views.error === undefined
      ? views.views.find((candidate) => candidate.id === workspaceApp.viewId)
      : undefined
    : (views.views.find((candidate) => candidate.id === active) ??
      views.views.find((candidate) => candidate.id === views.defaultId));
  // The last views shown stay mounted, hidden (UI-390).
  const [kept, setKept] = useState(NO_KEPT_VIEWS);
  // Where opening a file or a widget tab selects it (UI-372); a tab opened right after a thread switch waits for the
  // workspace's views, not the built-in view standing in while they load.
  // With the widgets of its layout, so `windows.run` finds a command's widget in a tab not selected (UI-1132).
  const shownWidgets = useMemo(() => (view === undefined ? [] : widgetsIn(view.tree)), [view]);
  useShownView(view?.id, state !== undefined, shownWidgets, view !== undefined && hasMainSlot(view.tree));
  // A window opened on a thread or workspace (UI-223) hides its shell until it shows that workspace's views, not the
  // built-in view standing in while the index and those views arrive.
  const [launching, setLaunching] = useWindowState(LAUNCHING);
  const launched = arrived && workspaceId !== undefined;
  const workspaceLost = workspaceApp?.workspaceId !== undefined && workspaceId === undefined;
  useLayoutEffect(() => {
    if (launching && (launched || workspaceLost)) {
      setLaunching(false);
    }
  }, [launching, launched, setLaunching, workspaceLost]);
  const keeping = keepViews(kept, workspaceId, view === undefined ? undefined : { id: view.id, view }, views.views);
  if (keeping !== kept) {
    setKept(keeping);
  }
  const addWidget = useAddWidget(workspaceId, state, view);
  const fileErrors = useMemo(
    (): FileErrorReport[] =>
      init.errors.map(({ file: which, message }) => ({ file: which === "user" ? "user" : ".omfp/init.ts", message })),
    [init.errors],
  );
  useFileErrorReports(fileErrors);
  // The defaults < the daemon's keymap entries (`Settings.keymap`) < the current workspace's `ctx.keys.bind` < the
  // init files', live (UI-097, UI-210, UI-262).
  const bindings = useBindings(
    defaults,
    peer?.keymap ?? settings.keymap,
    state,
    peer ? { ...init.bindings, user: peer.user } : init.bindings,
    !!peer,
  );
  const [whichKey] = useState(() => new WhichKeyState());
  useKeymap(
    bindings,
    now,
    keyTimers,
    whichKey,
    peer ? "peer" : remote ? "local" : "only",
    peer?.offline === true,
    peer?.sidebar,
    remote && sessions,
  );
  const [selectedThread] = useWindowState(SELECTED_THREAD);
  const welcome = useWelcome(selectedThread, !standalone);
  const focused = useWindowFocus(hasFocus);
  useWindowStateReport({
    workspaceId,
    threadId: remote ? undefined : selectedThread,
    focused,
    views,
    shown: view,
    bindings,
    live,
    source,
    standalone,
  });
  // The page's title names the thread, else the view shown (UI-1230): the desktop shell titles its window with it.
  const selectedSummary = useThreadSummary(selectedThread);

  const appRef = useRef<HTMLDivElement>(null);
  const asideRef = useRef<HTMLElement>(null);
  // The frame's own width picks the layout (UI-200); a short touch screen is a phone (UI-414).
  const breakpoint = useFrameBreakpoint(appRef);
  useLeftDrawer(breakpoint, asideRef);
  // Widgets read the layout (the chat header gives way on a phone, UI-419); set before paint, so no frame flashes.
  const [, setLayout] = useWindowState(FRAME_LAYOUT);
  useLayoutEffect(() => setLayout(breakpoint), [breakpoint, setLayout]);
  const revealColumn = useRevealColumn(breakpoint);
  const [barHost, setBarHost] = useState<HTMLElement | null>(null);
  const [leftOpen, setLeftOpen] = useWindowState(LEFT_OPEN);
  // A view's app (UI-1009) shows its view alone: no left column, no view tabs, no thread in the mode line; a full one
  // (UI-1021) shows all of them.
  const [appView] = useWindowState(APP_VIEW);
  const app = standalone || (appView !== undefined && appView.full !== true);
  // A wide frame's column collapsed to nothing, as chosen on the view shown (UI-985, UI-224); narrow and phone frames
  // keep their strip and drawer.
  const leftCollapsed = useLeftCollapsed();
  // The left column, unless a view's app shows its view alone or no slot fills it.
  const left = !app && leftSlot !== undefined;
  const collapsed = breakpoint === "wide" && leftCollapsed && left;
  const [area, setArea] = useWindowState(MOBILE_AREA);
  // A `main` slot (UI-905) replaces the view: its widget is the whole chat area, with no side area on a phone.
  const side = mainSlot === undefined && view !== undefined && chatCell(view.tree) !== undefined;
  // Without a bar (a standalone view shows none, UI-1732) a phone's cells are tabs of the view itself (UI-1734).
  const phoneBar = !standalone && (peer ? peer.phoneAreas : phoneBarSlot !== undefined);
  // There each view opens on its chat's cell, whatever tab the last one showed.
  // biome-ignore lint/correctness/useExhaustiveDependencies: another view (or workspace) shown resets the area.
  useLayoutEffect(() => {
    if (!phoneBar) {
      setArea("chat");
    }
  }, [view?.id, workspaceId, phoneBar, setArea]);
  // The view's side panel toggle (UI-1001); a phone shows the panel as its side area.
  const sidePanel =
    breakpoint !== "mobile" && view !== undefined && hasSideSlot(view.tree) ? sideKey(workspaceId, view.id) : undefined;
  const transcriptRail = slotOf("transcriptRail");
  const shell = useMemo(
    () => ({
      left: leftSlot,
      main: mainSlot,
      modeLine: modeLineSlot,
      phoneBar: phoneBarSlot,
      transcriptRail,
    }),
    [leftSlot, mainSlot, modeLineSlot, phoneBarSlot, transcriptRail],
  );
  useRememberLaunch(workspaceId, state, views, shell, selectedThread);
  const modeViews = useMemo(
    (): ShellViews => ({
      views: views.views.map(({ id, title }) =>
        live.includes(id) ? { id, title, live: strings.shell.layout.live(title) } : { id, title },
      ),
      current: view?.id,
      onSelect: (id) => chooseView(host, id),
    }),
    [views.views, view?.id, host, live],
  );
  const phoneBarButtons = peer
    ? peer.phoneBar
    : phoneBarSlot !== undefined && (
        <ShellSlot
          slot="phoneBar"
          reference={phoneBarSlot}
          workspaceId={workspaceId}
          views={state}
          registry={registry}
        />
      );
  const areaBar = !standalone && breakpoint === "mobile" && phoneBarButtons && !peer?.offline && (
    <PhoneBar key={phoneBarSlot} side={side} threads={left || peer?.drawer !== undefined} drawer={peer?.drawer}>
      {phoneBarButtons}
    </PhoneBar>
  );
  const showThreads = collapsed ? <ShowThreadsButton /> : undefined;
  // Cards in the chat draw their widget with the view slot and resolve `omfp:<name>` references in the window's
  // registry (UI-920); so do the shell slots widgets draw, the chat's rail (UI-1250).
  return (
    <WidgetRegistryScope value={registry}>
      <CardWidgetScope value={CardWidgetView}>
        <ShellSlotScope value={WidgetShellSlot}>
          <div
            ref={appRef}
            className="omfp-app"
            data-testid={peer ? "peer-view" : "app"}
            data-layout={breakpoint}
            data-launching={(launching && !launched) || undefined}
          >
            {!peer && (
              <DocumentTheme
                breakpoint={breakpoint}
                thread={remote?.name ?? (selectedSummary === undefined ? undefined : displayTitle(selectedSummary))}
                view={workspaceId === undefined || remote ? undefined : view?.title}
              />
            )}
            <ConnectionBanner />
            {standalone && (view === undefined || state === undefined) && (
              <StandaloneExit launching={launching} cached={view !== undefined} workspaceId={workspaceId} />
            )}
            {standalone && !launching && view === undefined && views.error === undefined && (
              <div className="omfp-banner" data-tone="error" role="alert">
                {appView === undefined
                  ? strings.shell.standalone.invalidAddress
                  : workspaceId === undefined
                    ? strings.shell.launch.unknownWorkspace(appView.workspace)
                    : strings.shell.layout.noView(workspaceApp.viewId)}
              </div>
            )}
            {views.error !== undefined && (
              <div className="omfp-banner" data-tone="error" role="alert" data-testid="view-error">
                {strings.shell.frame.invalidView(views.error)}
              </div>
            )}
            <InitErrors errors={init.errors} />
            {!standalone && <NoFlavorHint settings={settings} />}
            {settings.error !== null && settings.error !== undefined && (
              <div className="omfp-banner" data-tone="error" role="alert" data-testid="settings-error">
                {strings.shell.settings.error(settings.error)}
              </div>
            )}
            <main className="omfp-shell" data-testid="shell">
              {breakpoint === "narrow" && left && <LeftStrip />}
              {left && (
                <aside
                  ref={asideRef}
                  id={LEFT_COLUMN_ID}
                  className="omfp-frame__left"
                  data-testid="left-column"
                  {...{ [THREADS_ATTRIBUTE]: "" }}
                  data-open={(breakpoint !== "wide" && leftOpen) || undefined}
                  data-collapsed={collapsed || undefined}
                  hidden={collapsed}
                >
                  <div className="omfp-frame__threads">
                    {leftSlot === THREADS_REFERENCE ? (
                      <WidgetBoundary reference={THREADS_REFERENCE}>
                        <ThreadsWidget reveal={revealColumn} imports={imports} />
                      </WidgetBoundary>
                    ) : (
                      <WidgetSlot
                        reference={leftSlot}
                        props={NO_PROPS}
                        path="shell.left"
                        workspaceId={workspaceId}
                        views={state}
                        registry={registry}
                      />
                    )}
                  </div>
                  {breakpoint === "wide" && (
                    <div className="omfp-frame__left-foot">
                      <HideThreadsButton />
                      <DaemonVersion />
                    </div>
                  )}
                </aside>
              )}
              {breakpoint === "wide" && !collapsed && left && <LeftSplitter aside={asideRef} />}
              {remote && (
                <div className="omfp-frame__main">
                  <RemotePanel
                    key={remote.method}
                    row={remote}
                    offlineControls={
                      <OmfpProvider host={host}>
                        {breakpoint === "mobile"
                          ? left && barHost && createPortal(<PhoneThreadsButton />, barHost)
                          : showThreads}
                      </OmfpProvider>
                    }
                    openPeer={openPeer}
                    sessions={sessions}
                  >
                    {(offline) => (
                      <Frame
                        registry={registry}
                        bindings={defaults}
                        hasFocus={hasFocus}
                        focusWindow={focusWindow}
                        {...(peerPort && { notifications: peerPort })}
                        peer={{
                          offline,
                          sidebar: host.commands,
                          keymap: settings.keymap,
                          user: init.bindings.user,
                          showThreads: showThreads && !offline && (
                            <OmfpProvider host={host}>{showThreads}</OmfpProvider>
                          ),
                          drawer: left && breakpoint !== "wide" ? { open: leftOpen, setOpen: setLeftOpen } : undefined,
                          barHost,
                          phoneAreas: phoneBar,
                          phoneBar: (phoneBarButtons || (left && breakpoint !== "wide")) && (
                            <OmfpProvider host={host}>{phoneBarButtons || <PhoneThreadsButton />}</OmfpProvider>
                          ),
                        }}
                      />
                    )}
                  </RemotePanel>
                  <RemoteNotice />
                </div>
              )}
              <Activity mode={remote ? "hidden" : "visible"}>
                <div className="omfp-frame__main">
                  {mainSlot === undefined ? (
                    keeping.views.map((entry) => {
                      const shown = !welcome && view !== undefined && entry.id === view.id;
                      return (
                        <Activity key={entry.key} mode={shown ? "visible" : "hidden"}>
                          <ViewRenderer
                            view={entry.view}
                            registry={registry}
                            workspaceId={workspaceId}
                            views={state}
                            area={breakpoint === "mobile" ? (side ? area : "chat") : undefined}
                            onArea={phoneBar ? undefined : setArea}
                            shown={shown}
                          />
                        </Activity>
                      );
                    })
                  ) : (
                    <ShellSlot
                      slot="main"
                      reference={mainSlot}
                      workspaceId={workspaceId}
                      views={state}
                      registry={registry}
                    />
                  )}
                  {welcome && <Welcome />}
                  {(mainSlot !== undefined || (view !== undefined && !hasMainSlot(view.tree))) && (
                    <FloatingFile workspaceId={workspaceId} views={state} registry={registry} />
                  )}
                  <FloatingWidgets panels={views.panels} workspaceId={workspaceId} views={state} registry={registry} />
                  <RevealedWidget
                    view={view}
                    phone={breakpoint === "mobile"}
                    panels={views.panels}
                    workspaceId={workspaceId}
                    views={state}
                    registry={registry}
                  />
                  <FrameModeLine
                    appRef={appRef}
                    bindings={bindings}
                    views={modeViews}
                    whichKey={whichKey}
                    lead={peer ? peer.showThreads : showThreads}
                    trail={sidePanel === undefined ? undefined : <SidePanelButton panel={sidePanel} />}
                    phone={breakpoint === "mobile"}
                    app={app}
                    standalone={standalone}
                    slot={
                      modeLineSlot === undefined ? undefined : (
                        <ShellSlot
                          slot="modeLine"
                          reference={modeLineSlot}
                          workspaceId={workspaceId}
                          views={state}
                          registry={registry}
                        />
                      )
                    }
                  />
                </div>
              </Activity>
            </main>
            {!remote && (peer?.barHost ? createPortal(areaBar, peer.barHost) : areaBar)}
            {remote && breakpoint !== "wide" && <div ref={setBarHost} className="omfp-peer-bar" />}
            {left && <LeftColumnCommands breakpoint={breakpoint} />}
            {peer && <PeerSidebarCommands sidebar={peer.sidebar} />}
            {/* A standalone view has no thread whose approvals it could hide. */}
            {!remote && !standalone && view !== undefined && (
              <SafetyNet view={view} workspaceId={workspaceId} views={state} registry={registry} />
            )}
            <Toasts />
            <Login />
            <StatusLiveRegion />
            <DeleteWorkspaceDialog />
            <ResetViewsDialog />
            <CloseThreadDialog />
            {!peer && <GuestMediaDialog />}
            <Help bindings={bindings} now={now} />
            <Messages />
            <Describe bindings={bindings} />
            <GlobalCommands
              viewIds={viewIds}
              currentView={view?.id}
              widgets={widgetReferences(registry, state)}
              addWidget={addWidget}
            />
            {!peer && <ViewAppCommand view={view} />}
            <PaneCommands />
            <ContextMenuLayer peer={!!peer} imports={imports} />
            <Notifier port={notifications} hasFocus={hasFocus} focusWindow={focusWindow} />
            <PushCommand push={push} />
            {!standalone && <AgentFiles />}
            <AgentNotices />
            <OpenedUrls />
            <InitLoader workspaceId={workspaceId} views={state} />
            <WindowRequests workspaceId={workspaceId} views={state} registry={registry} timers={checkTimers} />
          </div>
        </ShellSlotScope>
      </CardWidgetScope>
    </WidgetRegistryScope>
  );
}

function DocumentTheme({
  breakpoint,
  thread,
  view,
}: {
  breakpoint: ReturnType<typeof useFrameBreakpoint>;
  thread: string | undefined;
  view: string | undefined;
}) {
  useDocumentTitle(thread, view);
  useVisualViewport(breakpoint);
  useAppearance();
  useUserTheme();
  return null;
}

/** The way to normal omfp from a standalone window without its view (UI-1733): its launch ended without one, or is
 * stuck on a failed connection or a refused subscription (whose error it shows). A launch under way shows nothing; nor
 * does a `cached` view waiting for the daemon to come back, only one the daemon refused. */
function StandaloneExit({
  launching,
  cached,
  workspaceId,
}: {
  launching: boolean;
  cached: boolean;
  workspaceId: string | undefined;
}): ReactNode {
  const { kind } = useConnection();
  const failure = useSnapshot((snapshot) => {
    const failed = (topic: string) => {
      const sync = snapshot.topics.find((state) => state.topic === topic)?.sync;
      return sync?.kind === "failed" ? sync.error.message : undefined;
    };
    return failed(INDEX_TOPIC) ?? (workspaceId === undefined ? undefined : failed(viewsTopic(workspaceId)));
  });
  const underWay = kind === "connecting" || kind === "connected" || (cached && kind === "reconnecting");
  if ((launching || cached) && failure === undefined && underWay) {
    return null;
  }
  return (
    <>
      {failure !== undefined && (
        <div className="omfp-banner" data-tone="error" role="alert">
          {failure}
        </div>
      )}
      <nav className="omfp-banner" aria-label={strings.shell.standalone.navigation}>
        <a href="/">{strings.shell.standalone.back}</a>
        {workspaceId !== undefined && (
          <>
            {" "}
            · <a href={`/#workspace=${encodeURIComponent(workspaceId)}`}>{strings.shell.standalone.newThread}</a>
          </>
        )}
      </nav>
    </>
  );
}

/** A shell slot a workspace fills (UI-905): its widget in a widget slot, with its error boundary and report. */
function ShellSlot({
  slot,
  reference,
  workspaceId,
  views,
  registry,
}: {
  slot: string;
  reference: string;
  workspaceId: string | undefined;
  views: ViewsState | undefined;
  registry: WidgetRegistry;
}): ReactNode {
  return (
    <div className="omfp-frame__slot" data-testid={`shell-${slot}`} data-slot={slot}>
      <WidgetSlot
        reference={reference}
        props={NO_PROPS}
        path={`shell.${slot}`}
        workspaceId={workspaceId}
        views={views}
        registry={registry}
      />
    </div>
  );
}

/**
 * A shell slot a widget draws (UI-1250, the chat's `transcriptRail`): the current workspace's widget for it, else the
 * user's init file's, in a widget slot; nothing when neither fills it.
 */
function WidgetShellSlot({ slot }: ShellSlotProps): ReactNode {
  const workspaceId = useCurrentWorkspaceId();
  const views = useViews(workspaceId);
  const cached = useCachedChrome(workspaceId, views);
  const settings = useSettings();
  const registry = useContext(WidgetRegistryScope);
  const reference = shellSlot((views ?? cached)?.manifest, slot) ?? settings.shell?.[slot] ?? undefined;
  return reference === undefined ? null : (
    <WidgetSlot
      reference={reference}
      props={NO_PROPS}
      path={`shell.${slot}`}
      workspaceId={workspaceId}
      views={views}
      registry={registry}
    />
  );
}

/** A presentation fallback, not a live `views` snapshot that could authorize rewriting layouts. */
function useCachedChrome(workspaceId: string | undefined, state: ViewsState | undefined) {
  const { launchCache } = useHost();
  const liveIndex = useSnapshot(indexLive);
  return state === undefined && (workspaceId !== undefined || !liveIndex)
    ? launchCache?.chrome(workspaceId)
    : undefined;
}

/** Copies rendered chrome only after the live topics confirmed it. The widget alias is derived asynchronously. */
function useRememberLaunch(
  workspaceId: string | undefined,
  state: ViewsState | undefined,
  views: Views,
  shell: Readonly<Record<string, string | undefined>>,
  selectedThread: string | undefined,
): void {
  const { frames, launchCache } = useHost();
  const base = useSnapshot((snapshot) =>
    snapshot.connection.kind === "connected" ? snapshot.connection.hello.widgetBase : undefined,
  );
  const [alias, setAlias] = useState<{ base: string; url: string }>();
  useEffect(() => {
    if (launchCache === undefined || base === undefined) return;
    let mounted = true;
    void offlineWidgetBase(base).then(
      (url) => {
        if (mounted && url !== undefined) setAlias({ base, url });
      },
      () => {
        // The shell is still usable if the browser cannot derive the alias.
      },
    );
    return () => {
      mounted = false;
    };
  }, [launchCache, base]);
  useEffect(() => {
    if (launchCache === undefined) return;
    const remember = () => {
      const snapshot = frames.getSnapshot();
      // Do not save an older React render while a new views snapshot is on the way to it.
      if (workspaceId !== undefined && snapshot.views.get(workspaceId) !== state) return;
      launchCache.remember(
        snapshot,
        workspaceId,
        views,
        shell,
        alias?.base === base ? alias?.url : undefined,
        selectedThread,
      );
    };
    remember();
    return frames.subscribe(() => {
      if (frames.getSnapshot().dirty.index) remember();
    });
  }, [frames, launchCache, workspaceId, state, views, shell, base, alias, selectedThread]);
}

/**
 * The one-line hint of a window whose user init file declares nothing daemon-wide (no flavor loaded, no setting, no
 * key, no slot): only the core shows, and how to get the default flavor back. Shown once the daemon told the window
 * how many models omp has (the index and settings arrived before that); closed for this window with its button.
 */
function NoFlavorHint({ settings }: { settings: Settings }): ReactNode {
  const models = useSnapshot((snapshot) => snapshot.index.models);
  const [closed, setClosed] = useState(false);
  const declared =
    settings.keymap.length > 0 ||
    settings.shell != null ||
    Object.keys(settings.ui).length > 0 ||
    settings.daemon != null ||
    settings.agents != null;
  if (closed || declared || models === null || settings.error !== null) {
    return null;
  }
  return (
    <div className="omfp-banner" data-tone="info" role="note" data-testid="no-flavor">
      {strings.shell.frame.noFlavor}
      <Button variant="quiet" size="sm" onPress={() => setClosed(true)} data-testid="no-flavor-close">
        {strings.shell.frame.noFlavorClose}
      </Button>
    </div>
  );
}

/**
 * The mode line and the frame's `data-mode`: a mode change (focusing the composer) renders them, not the frame. While
 * the wide column is collapsed the line starts with Show threads (UI-986). The `modeLine` slot receives the
 * resolved views and may render a switcher; the command line, which-key and the pickers stay in the frame. A
 * standalone view shows only those, while open (UI-1732).
 */
function FrameModeLine({
  appRef,
  bindings,
  views,
  whichKey,
  lead,
  trail,
  phone,
  app,
  standalone,
  slot,
}: {
  appRef: RefObject<HTMLDivElement | null>;
  bindings: readonly Binding[];
  views: ShellViews;
  whichKey: WhichKeyState;
  lead: ReactNode;
  trail: ReactNode;
  phone: boolean;
  app: boolean;
  standalone: boolean;
  slot: ReactNode;
}): ReactNode {
  const mode = useMode();
  const { commands } = useHost();
  const [editorMode] = useWindowState(EDITOR_MODE);
  // After the frame's ref is set (a child's layout effect runs before it on mount).
  useEffect(() => {
    appRef.current?.setAttribute("data-mode", mode);
  }, [appRef, mode]);
  const lines = (
    <>
      <CommandLine bindings={bindings} />
      <WhichKey state={whichKey} bindings={bindings} />
      <FilePickerLine />
      {!standalone && <ThreadPicker />}
      {!standalone && <ViewPicker views={views} />}
      <WorkspaceFilePicker />
    </>
  );
  if (standalone) {
    return <StandaloneCommandLine>{lines}</StandaloneCommandLine>;
  }
  return (
    <WindowModeLine
      mode={mode}
      vim={mode === "insert" ? editorMode : undefined}
      bindings={bindings}
      views={
        slot === undefined ? undefined : (
          <ShellViewsScope
            value={{
              ...views,
              visible: !app && mode !== "cmdline",
              phone,
              openPicker: () => commands.run("view.pick"),
            }}
          >
            {slot}
          </ShellViewsScope>
        )
      }
      lead={lead}
      trail={trail}
      phone={phone}
      app={app}
    >
      {lines}
    </WindowModeLine>
  );
}

/** The views shown before the workspace's arrive (UI-100): the user's default view, else (or invalid) the core's. */
function standInViews(view: SettingsView | null | undefined): Views {
  if (view === undefined || view === null) {
    return resolveViews(undefined);
  }
  const views = resolveViews({ default: view.id, views: { [view.id]: { title: view.title, layout: view.layout } } });
  return views.error === undefined ? views : resolveViews(undefined);
}

/**
 * The window's widget reports (AGT-026): tells the reporter which workspace it shows and the views topic position it
 * rendered, follows the window's console errors, and sends the report again on every new connection (the daemon
 * forgets a closed connection's report, PRT-043).
 */
function useWindowReports(workspaceId: string | undefined): void {
  const { reports } = useHost();
  const position = useSnapshot((snapshot) =>
    workspaceId === undefined
      ? undefined
      : snapshot.topics.find((topic) => topic.topic === viewsTopic(workspaceId))?.position,
  );
  const epoch = position?.epoch;
  const seq = position?.seq;
  useEffect(() => {
    reports.show(workspaceId, epoch === undefined || seq === undefined ? undefined : { epoch, seq });
  }, [reports, workspaceId, epoch, seq]);
  useEffect(() => reports.watchConsole(window), [reports]);
  const hello = useSnapshot((snapshot) =>
    snapshot.connection.kind === "connected" ? snapshot.connection.hello : undefined,
  );
  useEffect(() => {
    if (hello !== undefined) {
      reports.resend();
    }
  }, [reports, hello]);
}

/**
 * Tells the daemon the errors of the init files (UI-304), with its widget reports (`widgets.report` `fileErrors`), so
 * agents read them (`views.errors`).
 */
function useFileErrorReports(errors: readonly FileErrorReport[]): void {
  const { reports } = useHost();
  useEffect(() => reports.setFileErrors(errors), [reports, errors]);
}

/** What the sidebar section of the shown import passes on to its conversation (UI-1735). Only these: the same command
 * on a local row, or on a peer no longer live, must not reach the peer. */
const PEER_SECTION_COMMANDS: readonly string[] = ["cmdline.open", "thread.new"];

/**
 * One global key handler for the window (UI-095), showing waiting sequences in the which-key panel (UI-320); a click
 * or the window losing the focus drops a waiting sequence (UI-322).
 */
function useKeymap(
  bindings: readonly Binding[],
  now: () => number,
  timers: KeyTimers,
  whichKey: WhichKeyState,
  scope: "peer" | "local" | "only",
  disabled: boolean,
  sidebar?: CommandRegistry,
  sessions?: PeerSessions,
): void {
  const { client, commands } = useHost();
  useEffect(() => {
    const handler = createKeyHandler({
      bindings,
      commands: sidebar
        ? {
            run(id, args, scopes) {
              if (SIDEBAR_COMMANDS.includes(id)) return sidebar.run(id, args);
              return !disabled && commands.run(id, args, scopes);
            },
          }
        : {
            run(id, args, scopes) {
              const shown = PEER_SECTION_COMMANDS.includes(id) ? sessions?.visible : undefined;
              const section = document.activeElement?.closest<HTMLElement>("[data-imported]")?.dataset.workspaceId;
              if (shown === undefined || section !== shown.method) return commands.run(id, args, scopes);
              const live = [client.model, shown.host.client.model].every(
                ({ connection }) => connection.kind === "connected",
              );
              return live && indexLive(shown.host.frames.getSnapshot()) && shown.host.commands.run(id, args);
            },
          },
      now,
      whichKey: { timers, show: (pending) => whichKey.set(pending) },
    });
    const { cancel } = handler;
    const keydown = (event: KeyboardEvent) => {
      // With no focused element, chords belong to the visible conversation.
      const target = event.target;
      const ofPeer =
        target === document.body ||
        target === document ||
        // Show threads stands for the shared sidebar, also on the peer's mode line (UI-986).
        (inPeer(target) && target instanceof Element && !target.closest(`[${THREADS_ATTRIBUTE}]`));
      if (scope === "only" || (scope === "peer") === ofPeer) handler(event);
      else cancel();
    };
    document.addEventListener("keydown", keydown);
    document.addEventListener("pointerdown", cancel, true);
    window.addEventListener("blur", cancel);
    return () => {
      document.removeEventListener("keydown", keydown);
      document.removeEventListener("pointerdown", cancel, true);
      window.removeEventListener("blur", cancel);
      cancel();
    };
  }, [bindings, client, commands, now, timers, whichKey, scope, disabled, sidebar, sessions]);
}

interface SafetyNetProps {
  readonly view: ResolvedView;
  readonly workspaceId: string | undefined;
  readonly views: ViewsState | undefined;
  readonly registry: WidgetRegistry;
}

/**
 * A view without the built-in `omfp:chat` or `omfp:interactions` can never hide an approval: the frame renders the
 * interactions itself (AGT-015). A workspace widget overriding them (AGT-022) does not count.
 */
function SafetyNet({ view, workspaceId, views, registry }: SafetyNetProps): ReactNode {
  const user = useSnapshot((snapshot) => snapshot.index.widgets);
  const covered = INTERACTION_WIDGETS.some(
    (reference) =>
      containsWidget(view.tree, [reference]) &&
      resolveWidget(reference, workspaceId, views, registry, user).kind === "builtin",
  );
  if (covered) {
    return null;
  }
  return (
    <aside className="omfp-safety-net" data-testid="safety-net">
      <WidgetBoundary reference="omfp:interactions">
        <InteractionsWidget />
      </WidgetBoundary>
    </aside>
  );
}
