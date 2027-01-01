/**
 * Renders a validated view (AGT-010): containers become flex rows and columns, tabs or stacked layers; each widget
 * renders in its own slot, so a failing widget shows its error in place and the rest of the window keeps working.
 * Each widget is a pane of View mode, focusable itself, and a tabs container steps its tabs for `g t`/`g T` (UI-095).
 * Splitters between the cells of each `row` and `col` resize them for this window (UI-206); `views.json` keeps the
 * defaults. On a phone (UI-204) the view shows one area at a time and its rows as tabs, without splitters.
 */

import { Icon, Tab, TabList, TabPanel, Tabs } from "@omfp/kit";
import type { ViewsState } from "@omfp/protocol";
import {
  Activity,
  type ComponentProps,
  Fragment,
  memo,
  type ReactNode,
  type RefObject,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { focusPane, shownPanes, TAB_STEP_EVENT } from "../keymap/panes.ts";
import { closeOpened, useWorkspaceFolder } from "../sdk/files.ts";
import { type FileTabsState, REVEAL_WIDGET, useFileTabs, useHost, useWindowState, widgetTabId } from "../sdk/index.ts";
import { sameJson } from "../sdk/json.ts";
import { HIDDEN_TABS, WORKSPACE_APP } from "../sdk/keys.ts";
import { useChosenTab } from "../sdk/tab-choices.ts";
import { strings } from "../strings/index.ts";
import { workspaceTabId } from "../vm/files.ts";
import { hiddenAt, hiddenKey, withShown } from "../vm/hidden-tabs.ts";
import { ClosableTabLabel, closableTabBarHandlers } from "./closable-tab.tsx";
import { closeLayoutTab, hideLayoutTab } from "./close-tab.ts";
import { declaredTree, resizeSizes, writtenTree } from "./edit.ts";
import {
  type Area,
  chatCell,
  childKeys,
  containsReveal,
  holdsChat,
  keysAt,
  type LayoutTree,
  MAIN_SLOT,
  nodeAtKeys,
  tabbedOnPhone,
  tabsHold,
  widgetsIn,
} from "./layout.ts";
import { type OpenedTab, openedFileTab, renderOpenedPanel, renderOpenedTab } from "./opened-tab.tsx";
import type { WidgetRegistry } from "./resolve.ts";
import { isSideSlot, SIDE_COLLAPSED, sideKey, withSide } from "./side.ts";
import { effectiveSizes, PANE_SIZES, sizesKey, withSizes } from "./sizes.ts";
import { WidgetSlot } from "./slot.tsx";
import { Resizer } from "./splitter.tsx";
import type { ResolvedView } from "./views.ts";

const text = strings.shell.frame;
const layoutText = strings.shell.layout;

export interface ViewRendererProps {
  readonly view: ResolvedView;
  readonly registry: WidgetRegistry;
  /** The workspace whose view this is; `undefined` without a current workspace. */
  readonly workspaceId?: string | undefined;
  /** That workspace's views state (widget folders, stored state); `undefined` until it arrives. */
  readonly views?: ViewsState | undefined;
  /** On a phone (UI-204): the area shown; absent on wider frames. */
  readonly area?: Area | undefined;
  /** On a phone without a bar to switch areas (UI-1734): the root row shows all its cells as tabs, which set the area. */
  readonly onArea?: ((area: Area) => void) | undefined;
  /** `false` for a view the frame keeps mounted hidden (UI-390): its root is a `kept-view`, not the `view`. */
  readonly shown?: boolean;
}

/** What every node of one render shares. */
interface Scope {
  readonly registry: WidgetRegistry;
  readonly workspaceId: string | undefined;
  readonly views: ViewsState | undefined;
  readonly viewId: string;
  /** On a phone: the area shown. */
  readonly area: Area | undefined;
  /** Set when the root row's tabs switch the area ({@link ViewRendererProps.onArea}). */
  readonly onArea?: ((area: Area) => void) | undefined;
  /** The view's tree as `views.json` holds it, which closing a layout tab rewrites (UI-375); `undefined` for an init
   * file's view, a floating panel, or while the views topic has not answered or refuses the file. */
  readonly written: LayoutTree | undefined;
  /** The view's tree as the init files declare it (PRT-510): its tabs close in this window only (UI-1130); `undefined`
   * where {@link written} is. */
  readonly declared: LayoutTree | undefined;
  /** The view's root, from which a tab's identity keys run ({@link keysAt}); `undefined` for a floating panel. */
  readonly root: LayoutTree | undefined;
}

/**
 * A view. Kept mounted while hidden (UI-390), it gives up the focus as it hides (its elements stay in the DOM, not
 * shown) and takes it back where it was when it shows again.
 */
export const ViewRenderer = memo(function ViewRenderer({
  view,
  registry,
  workspaceId,
  views,
  area,
  onArea,
  shown = true,
}: ViewRendererProps): ReactNode {
  const written = useMemo(
    () => (views === undefined || view.init !== undefined ? undefined : writtenTree(views, view.id)),
    [views, view.id, view.init],
  );
  const declared = useMemo(
    () => (views === undefined || view.init !== undefined ? undefined : declaredTree(views, view.id)),
    [views, view.id, view.init],
  );
  const scope: Scope = {
    registry,
    workspaceId,
    views,
    viewId: view.id,
    area,
    onArea,
    written,
    declared,
    root: view.tree,
  };
  const root = useRef<HTMLDivElement>(null);
  const focused = useRef<HTMLElement | null>(null);
  // Effects are cleaned up as `<Activity>` hides the view and run again as it shows it. The layout cleanup sees the
  // focus before React's commit puts it back on the element it was on; the passive one, after.
  useLayoutEffect(() => {
    const element = root.current;
    const before = focused.current;
    focused.current = null;
    if (before?.isConnected === true && element?.contains(before) === true) {
      before.focus({ preventScroll: true });
    }
    return () => {
      const active = document.activeElement;
      if (element !== null && active instanceof HTMLElement && element.contains(active)) {
        focused.current = active;
      }
    };
  }, []);
  useEffect(() => {
    const element = root.current;
    return () => {
      const active = document.activeElement;
      if (element !== null && active instanceof HTMLElement && element.contains(active)) {
        active.blur();
      }
    };
  }, []);
  return (
    <div
      ref={root}
      className="omfp-view"
      data-testid={shown ? "view" : "kept-view"}
      data-view={view.id}
      data-area={area}
    >
      <Node tree={view.tree} path="0" scope={scope} />
    </div>
  );
});

export interface PanelLayoutProps {
  /** The panel's id (AGT-060): its nodes' paths start at `panel:<id>`. */
  readonly id: string;
  readonly tree: LayoutTree;
  readonly registry: WidgetRegistry;
  readonly workspaceId: string | undefined;
  readonly views: ViewsState | undefined;
}

/** A floating panel's node (UI-230), rendered like a view's nodes. */
export function PanelLayout({ id, tree, registry, workspaceId, views }: PanelLayoutProps): ReactNode {
  const path = `panel:${id}`;
  const scope: Scope = {
    registry,
    workspaceId,
    views,
    viewId: path,
    area: undefined,
    written: undefined,
    declared: undefined,
    root: undefined,
  };
  return <Node tree={tree} path={path} scope={scope} />;
}

function Node({ tree, path, scope }: { tree: LayoutTree; path: string; scope: Scope }): ReactNode {
  if (tree.kind === "widget") {
    return (
      // A pane of View mode (UI-095): focusable, so a click anywhere in it or `Ctrl-w` puts the window in View mode.
      <div className="omfp-view__item omfp-focus-inset" tabIndex={-1}>
        <WidgetSlot
          reference={tree.name}
          props={tree.props}
          path={path}
          workspaceId={scope.workspaceId}
          views={scope.views}
          registry={scope.registry}
        />
      </div>
    );
  }
  if (tree.kind === "tabs") {
    return <TabsNode tree={tree} path={path} scope={scope} />;
  }
  return <Cells tree={tree} path={path} scope={scope} />;
}

/**
 * Selects the tab whose subtree holds the widget of the window's latest reveal request (UI-274), when it arrives (with
 * an `instance`, the tab holding that instance's node, UI-1105); a
 * declared tab this window closed shows again first (UI-1132), unless the request names another workspace than the
 * view's (`workspaceId`), whose widget floats instead (UI-741). `tabs` are the container's own children with their tab
 * ids, `show` shows hidden ones again. The request stays until the innermost container holding the widget selected its
 * tab, which then drops it: a container inside a tab not selected (its effects paused) or hidden (not mounted) selects
 * its own once the outer one showed it, so every tab around the widget ends up selected. On a `phone` the cells shown
 * as tabs take part (`useRevealCell`).
 */
function useRevealTab<T extends { child: LayoutTree; id: string; hidden: boolean }>(
  tabs: readonly T[],
  select: (id: string) => void,
  show: (tabs: readonly T[]) => void,
  workspaceId: string | undefined,
  phone: boolean,
): void {
  const [request, setRequest] = useWindowState(REVEAL_WIDGET);
  const ours = request?.workspaceId === undefined || request.workspaceId === workspaceId;
  const found = request === undefined ? undefined : tabs.find(({ child }) => containsReveal(child, request));
  const latest = useRef({ select, show, found });
  latest.current = { select, show, found };
  const target = found?.id;
  // A boolean, not the tab: its object is new at every render.
  const hidden = found?.hidden === true;
  const innermost = request !== undefined && found !== undefined && !tabsHold(found.child, request, phone);
  useEffect(() => {
    const tab = latest.current.found;
    if (request !== undefined && ours && target !== undefined) {
      if (hidden && tab !== undefined) {
        latest.current.show([tab]);
      }
      latest.current.select(target);
      if (innermost) {
        setRequest((current) => (current === request ? undefined : current));
      }
    }
  }, [request, target, hidden, ours, innermost, setRequest]);
}

/**
 * On a phone, picks the cell shown as a tab (UI-204) that holds the widget of the window's latest reveal request, as
 * `useRevealTab` selects a tab, and drops the request when no container inside that cell holds the widget (UI-274,
 * UI-1132). `tabbed` says whether this row or column shows its cells as tabs, `choices` the cells it may show.
 */
function useRevealCell(
  tree: Exclude<LayoutTree, { kind: "widget" }>,
  tabbed: boolean,
  choices: readonly number[],
  pick: (index: number) => void,
  workspaceId: string | undefined,
): void {
  const [request, setRequest] = useWindowState(REVEAL_WIDGET);
  const ours = request?.workspaceId === undefined || request.workspaceId === workspaceId;
  const index =
    !tabbed || request === undefined ? -1 : tree.children.findIndex((child) => containsReveal(child, request));
  const child = tree.children[index];
  const innermost = request !== undefined && child !== undefined && !tabsHold(child, request, true);
  const target = choices.includes(index) ? index : undefined;
  const latest = useRef(pick);
  latest.current = pick;
  useEffect(() => {
    if (request === undefined || index === -1) {
      return;
    }
    // Another workspace's request floats (UI-741): a cell here with the same widget is not what it asks for.
    if (target !== undefined && ours) {
      latest.current(target);
    }
    if (ours && innermost) {
      setRequest((current) => (current === request ? undefined : current));
    }
  }, [request, index, target, ours, innermost, setRequest]);
}

/**
 * Shows the view's collapsed side panel when the window's latest reveal request names a widget it holds (UI-1001), so
 * the header's background badge or `:jobs` show what they reveal.
 */
function useRevealSide(
  tree: Exclude<LayoutTree, { kind: "widget" }>,
  tabs: readonly { child: LayoutTree }[],
  scope: Scope,
): void {
  const [request] = useWindowState(REVEAL_WIDGET);
  const [, setSideCollapsed] = useWindowState(SIDE_COLLAPSED);
  const [standalone] = useWindowState(WORKSPACE_APP);
  // A standalone view always shows its panel (UI-1732): the ordinary window's choice stays as it is.
  const reveals =
    standalone === undefined &&
    scope.area === undefined &&
    isSideSlot(tree) &&
    request !== undefined &&
    (request.workspaceId === undefined || request.workspaceId === scope.workspaceId) &&
    tabs.some(({ child }) => containsReveal(child, request));
  const panel = sideKey(scope.workspaceId, scope.viewId);
  useEffect(() => {
    // Each new request (a new `nonce`) shows the panel again, even after the user hid it since.
    if (request !== undefined && reveals) {
      setSideCollapsed((list) => withSide(list, panel, false));
    }
  }, [request, reveals, panel, setSideCollapsed]);
}

/** Marks the edges of a tab list scrolled sideways with more tabs past them (`data-more-start`, `data-more-end`). */
export function markTabEdges(list: HTMLElement): void {
  const start = list.scrollLeft > 1;
  const end = list.scrollLeft + list.clientWidth < list.scrollWidth - 1;
  list.toggleAttribute("data-more-start", start);
  list.toggleAttribute("data-more-end", end);
}

/**
 * The ref of a tab bar: one row whose list scrolls sideways without a visible scrollbar (UI-452). The edges with more
 * tabs past them fade, a vertical wheel over the list scrolls it sideways (with Ctrl it zooms the page, UI-283), and
 * the selected tab scrolls into view whenever the selection changes (a reveal, UI-274, may pick a tab out of view).
 */
function useTabBar(selected: string | undefined): RefObject<HTMLDivElement | null> {
  const bar = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const list = bar.current?.querySelector<HTMLElement>('[role="tablist"]');
    if (list === null || list === undefined) {
      return undefined;
    }
    const mark = () => markTabEdges(list);
    const wheel = (event: WheelEvent) => {
      if (!event.ctrlKey && Math.abs(event.deltaY) > Math.abs(event.deltaX) && list.scrollWidth > list.clientWidth) {
        event.preventDefault();
        list.scrollLeft += event.deltaY;
      }
    };
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(mark);
    observer?.observe(list);
    for (const tab of list.children) {
      observer?.observe(tab);
    }
    list.addEventListener("scroll", mark, { passive: true });
    list.addEventListener("wheel", wheel, { passive: false });
    mark();
    return () => {
      observer?.disconnect();
      list.removeEventListener("scroll", mark);
      list.removeEventListener("wheel", wheel);
    };
  });
  useEffect(() => {
    if (selected !== undefined) {
      bar.current
        ?.querySelector<HTMLElement>('[role="tab"][data-selected]')
        ?.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  }, [selected]);
  return bar;
}

/**
 * `g t` / `g T` (UI-095): the tabs container holding `anchor` (its tab bar, or a marker) answers {@link TAB_STEP_EVENT}
 * from inside it, selecting the next or previous of its tabs `ids` (wrapping around) and focusing the pane of the tab it
 * shows. `TabsNode`, a phone's tabbed cells (`Cells`) and the floating file panel use it.
 */
export function useTabSteps(
  anchor: RefObject<HTMLElement | null>,
  ids: readonly string[],
  selected: string | undefined,
  select: (id: string) => void,
): void {
  const latest = useRef({ ids, selected, select });
  latest.current = { ids, selected, select };
  const stepped = useRef(false);
  // Every render: the tab bar shows only once there are two tabs.
  useEffect(() => {
    const root = anchor.current?.parentElement;
    if (root === null || root === undefined) {
      return undefined;
    }
    const step = (event: Event) => {
      const by: unknown = event instanceof CustomEvent ? event.detail : undefined;
      if (by !== 1 && by !== -1) {
        return;
      }
      const { ids, selected, select } = latest.current;
      const at = selected === undefined ? 0 : ids.indexOf(selected);
      const next = ids[(at + by + ids.length) % ids.length];
      if (next === undefined) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      stepped.current = true;
      select(next);
    };
    root.addEventListener(TAB_STEP_EVENT, step);
    return () => root.removeEventListener(TAB_STEP_EVENT, step);
  });
  // Once the tab shows: its panel was hidden until this commit. The other tabs, and those of nested containers, stay
  // mounted, hidden: the first pane that shows is the selected tab's.
  useLayoutEffect(() => {
    if (!stepped.current || selected === undefined) {
      return;
    }
    stepped.current = false;
    const root = anchor.current?.parentElement;
    const pane = root === null || root === undefined ? undefined : shownPanes(root)[0];
    if (pane !== undefined) {
      focusPane(pane);
    }
  }, [anchor, selected]);
}

/** This window's open files of the workspace, then the widgets reveals opened in the `main` slot. A widget tab has no
 * props but the `instance` its reveal asked for (UI-1105): without one its instance (useStored, AGT-018) is its
 * reference, as a view node without `instance`. */
function openedTabs(files: FileTabsState): OpenedTab[] {
  return [
    ...files.tabs.map(openedFileTab),
    ...files.widgets.map(({ reference, instance }) => ({
      id: widgetTabId(reference, instance),
      kind: "widget" as const,
      title: instance === undefined ? widgetTitle(reference) : text.instanceTitle(widgetTitle(reference), instance),
      tooltip: instance === undefined ? reference : `${reference} ${instance}`,
      reference,
      props: instance === undefined ? {} : { instance },
      file: undefined,
    })),
  ];
}

/**
 * A `tabs` container: one tab per child. The selected tab is remembered per thread (the draft thread's per workspace)
 * and view (UI-372); one remembered that is gone (closed, removed from the view) gives way to the first tab. The one
 * with `"id": "main"` (UI-115) also holds this window's open files of the workspace and the widgets reveals opened
 * there (UI-373), after its own children; a middle click closes the opened tab under the pointer (UI-365), as browsers
 * and editors do. Its own children close too, as `views.json` edits (UI-375), when another one stays and they do not
 * hold the conversation. One tab alone needs no tab bar (AGT-010): the default view's `main` slot holds the chat alone
 * until files open. Every tab stays mounted, the ones not selected hidden with their effects paused, so they show
 * again as they were (UI-400): a file keeps its edit.
 */
function TabsNode({
  tree,
  path,
  scope,
}: {
  tree: Exclude<LayoutTree, { kind: "widget" }>;
  path: string;
  scope: Scope;
}): ReactNode {
  const main = tree.props.id === MAIN_SLOT;
  const host = useHost();
  const files = useFileTabs(scope.workspaceId);
  const folder = useWorkspaceFolder(scope.workspaceId);
  const [kept, select] = useChosenTab(scope.viewId, main ? MAIN_SLOT : path);
  // A file's tab selected with another spelling of its path (UI-119) is that file's tab.
  const chosen = main && kept !== undefined ? workspaceTabId(folder, kept) : kept;
  // The choice when a close completes: one the user made meanwhile stays.
  const latest = useRef(chosen);
  latest.current = chosen;
  // Closing an opened tab selects its neighbour here, in this view or floating panel (UI-366, UI-372).
  const closeTab = (id: string) => {
    if (scope.workspaceId !== undefined) {
      closeOpened(host, scope.workspaceId, id, scope.viewId);
    }
  };
  // A tab's id is its child's identity among its siblings, not its position: a tab closed before it (here or in
  // another window) leaves its id, its selection and its state alone (UI-375).
  const keys = childKeys(tree.children);
  // A child the init files declare there (PRT-510) closes in this window only: hidden, not mounted (UI-1130).
  const [hiddenTabs, setHiddenTabs] = useWindowState(HIDDEN_TABS);
  const viewKey =
    scope.workspaceId === undefined || scope.declared === undefined
      ? undefined
      : hiddenKey(scope.workspaceId, scope.viewId);
  const own = tree.children.map((child, index) => {
    const at = `${path}.${index}`;
    const identity = scope.root === undefined ? undefined : keysAt(scope.root, at);
    const declared =
      identity !== undefined && scope.declared !== undefined && sameJson(nodeAtKeys(scope.declared, identity), child);
    const hidden =
      declared &&
      viewKey !== undefined &&
      identity !== undefined &&
      hiddenAt(hiddenTabs, viewKey, identity, child) !== undefined;
    return { child, path: at, id: `layout:${keys[index]}`, identity, declared, hidden };
  });
  const shown = own.filter((tab) => !tab.hidden);
  const hiddenHere = own.filter((tab) => tab.hidden);
  // Shows hidden tabs of this container again (UI-1131).
  const show = (tabs: readonly { identity: readonly string[] | undefined }[]) => {
    if (viewKey !== undefined) {
      setHiddenTabs((all) =>
        withShown(all, viewKey, (entry) => tabs.some((tab) => sameJson(tab.identity, entry.keys))),
      );
    }
  };
  // Another window closing the last tab shown here (a live one, UI-375) leaves only tabs this window hid: the first
  // shows again (UI-1130).
  const [firstHidden] = hiddenHere;
  const emptied = shown.length === 0 && firstHidden !== undefined;
  const showFirst = useRef(() => {});
  showFirst.current = () => firstHidden !== undefined && show([firstHidden]);
  useEffect(() => {
    if (emptied) {
      showFirst.current();
    }
  }, [emptied]);
  const opened = main ? openedTabs(files) : [];
  useRevealTab(own, select, show, scope.workspaceId, scope.area !== undefined);
  useRevealSide(tree, own, scope);
  const ids = [...shown.map(({ id }) => id), ...opened.map(({ id }) => id)];
  const selected = chosen !== undefined && ids.includes(chosen) ? chosen : ids[0];
  const bar = useTabBar(selected);
  useTabSteps(bar, ids, selected, select);
  const slot = main ? MAIN_SLOT : undefined;
  // An own child closes when views.json has the same node there, in a container keeping another one, and it does not
  // hold the conversation (UI-375); a tab an init file added or changed stays.
  const written = treeAt(scope.written, path);
  const writtenTabs = written?.kind === "tabs" && written.children.length > 1 ? written.children : undefined;
  // A declared child hides while another tab of the container stays shown (UI-1130); a live one closes as UI-375 says.
  const closable = (child: LayoutTree, index: number) => {
    const tab = own[index];
    if (tab === undefined || holdsChat(child)) {
      return false;
    }
    if (tab.declared) {
      return viewKey !== undefined && shown.length > 1;
    }
    // Not the last tab shown, whose declared siblings this window closed: the container would show nothing.
    return writtenTabs !== undefined && sameJson(writtenTabs[index], child) && shown.length > 1;
  };
  const editable = own.some(({ child }, index) => closable(child, index));
  // Closing an own child hides it here (a declared one) or writes views.json; a closed selected tab gives way to its
  // neighbour (UI-375, UI-1130).
  const closeOwn = (index: number) => {
    const target = own[index];
    const keys = scope.written === undefined ? undefined : keysAt(scope.written, target?.path ?? "");
    if (target === undefined || scope.workspaceId === undefined) {
      return;
    }
    const at = ids.indexOf(target.id);
    const next = selected === target.id ? (ids[at + 1] ?? ids[at - 1]) : undefined;
    const title = nodeTitle(target.child);
    if (target.declared) {
      if (viewKey !== undefined && target.identity !== undefined) {
        const widgets = widgetsIn(target.child);
        hideLayoutTab(host, viewKey, { keys: target.identity, node: target.child, title, widgets });
        if (next !== undefined) {
          select(next);
        }
      }
      return;
    }
    if (keys === undefined) {
      return;
    }
    const tab = { workspaceId: scope.workspaceId, viewId: scope.viewId, keys, node: target.child, title };
    void closeLayoutTab(host, tab).then((written) => {
      const unchanged = latest.current === undefined || latest.current === target.id;
      if (written && next !== undefined && unchanged) {
        select(next);
      }
    });
  };
  const close = (id: string) => {
    const index = own.findIndex((tab) => tab.id === id);
    if (index === -1) {
      closeTab(id);
    } else {
      closeOwn(index);
    }
  };
  const [only] = shown;
  // A container with tabs this window closed keeps its tab bar for the button showing them again (UI-1131).
  if (only !== undefined && ids.length === 1 && hiddenHere.length === 0) {
    return (
      <div className="omfp-view__tabs" data-layout="tabs" data-path={path} data-slot={slot}>
        <div className="omfp-view__panel">
          <Node tree={only.child} path={only.path} scope={scope} />
        </div>
      </div>
    );
  }
  return (
    <Tabs
      className="omfp-view__tabs"
      data-layout="tabs"
      data-path={path}
      data-slot={slot}
      {...(selected === undefined ? {} : { selectedKey: selected })}
      onSelectionChange={(key) => select(String(key))}
    >
      <div className="omfp-view__tabbar" ref={bar} {...(main || editable ? closableTabBarHandlers(close) : {})}>
        <TabList aria-label={strings.shell.responsive.tabs(tree.kind, main ? MAIN_SLOT : path)}>
          {[
            ...own.flatMap(({ child, id, hidden }, index) => {
              if (hidden) {
                return [];
              }
              const closes = closable(child, index);
              return (
                <Tab key={id} id={id} data-testid="view-tab" data-tab={closes ? id : undefined}>
                  {closes ? (
                    <ClosableTabLabel
                      id={id}
                      title={nodeTitle(child)}
                      tooltip={child.kind === "widget" ? child.name : child.kind}
                      kind="layout"
                      onClose={close}
                    />
                  ) : (
                    nodeTitle(child)
                  )}
                </Tab>
              );
            }),
            ...opened.map((tab) => renderOpenedTab(tab, closeTab)),
          ]}
        </TabList>
        {hiddenHere.length > 0 && (
          <button
            type="button"
            className="omfp-view__restore omfp-focus-inset"
            data-testid="hidden-tabs-restore"
            title={layoutText.restore(hiddenHere.map(({ child }) => nodeTitle(child)))}
            aria-label={layoutText.restore(hiddenHere.map(({ child }) => nodeTitle(child)))}
            onClick={() => show(hiddenHere)}
          >
            <Icon name="undo-2" />
            {hiddenHere.length}
          </button>
        )}
      </div>
      {shown.map(({ child, path: at, id }) => (
        <TabPanel key={id} id={id} className="omfp-view__panel" keepMounted>
          <Node tree={child} path={at} scope={scope} />
        </TabPanel>
      ))}
      {opened.map((tab) => renderOpenedPanel(tab, scope, "omfp-view__panel"))}
    </Tabs>
  );
}

/** Widgets as tall as their content in a `col` (styles.css), which a splitter cannot resize. */
const FIXED_WIDGETS = ["omfp:header"];

/**
 * A `row`, `col` or `stack`: its children side by side, stacked or layered, with a splitter between the cells of a
 * `row` or `col`. A splitter resizes the cells for this window (kept by workspace, view and path; a double click goes
 * back to the view's sizes). On a phone the cells of a row are tabs (all mounted, one shown) and the view's root row
 * shows the chat area or the side area (UI-204).
 */
function Cells({
  tree,
  path,
  scope,
}: {
  tree: Exclude<LayoutTree, { kind: "widget" }>;
  path: string;
  scope: Scope;
}): ReactNode {
  const { area } = scope;
  const key = sizesKey(scope.workspaceId, scope.viewId, path);
  const [own, setOwn] = useWindowState(PANE_SIZES);
  const [sideCollapsed] = useWindowState(SIDE_COLLAPSED);
  const [standalone] = useWindowState(WORKSPACE_APP);
  const count = tree.children.length;
  const keys = childKeys(tree.children);
  const sizes = effectiveSizes(tree.props.sizes, own[key], count);
  // A pointer drag's sizes, shown until the window's new sizes arrive.
  const [preview, setPreview] = useState<{ base: readonly number[] | undefined; sizes: readonly number[] }>();
  const shown = preview !== undefined && preview.base === sizes ? preview.sizes : sizes;
  const current = sizes ?? tree.children.map(() => 1);
  const phone = area !== undefined;
  const resizable = !phone && (tree.kind === "row" || tree.kind === "col");
  // The view's side panel, collapsed by this window (UI-1001): kept mounted, hidden with its splitter. A
  // standalone view has no button to bring it back, so it always shows it (UI-1732).
  const collapsedSide =
    !phone && standalone === undefined && sideCollapsed.includes(sideKey(scope.workspaceId, scope.viewId));
  const gone = (index: number) => {
    const child = tree.children[index];
    return collapsedSide && child !== undefined && isSideSlot(child);
  };
  const fixed = (index: number) => {
    const child = tree.children[index];
    return tree.kind === "col" && child?.kind === "widget" && FIXED_WIDGETS.includes(child.name);
  };
  // A content-tall cell (the header) never takes a weight, and beside one the others share the whole free room: the
  // window's sizes of this path may come from another container that stood there before (`views.json` changed), whose
  // weights would stretch the header or, summing under 1, leave part of the room empty.
  const indices = tree.children.map((_, index) => index);
  const flexible = indices.filter((index) => !fixed(index));
  const total = flexible.reduce((sum, index) => sum + (shown?.[index] ?? 1), 0);
  const scale = flexible.length === indices.length || total === 0 ? 1 : flexible.length / total;
  const grow = (index: number) => (shown === undefined || fixed(index) ? undefined : (shown[index] ?? 1) * scale);
  // Every `row` is tabs on a phone, and a `col` without the conversation (a header over the chat stays stacked).
  const boxes = tree.kind === "col" && !holdsChat(tree);
  const tabbed = phone && tabbedOnPhone(tree);
  const chat = tabbed && path === "0" ? chatCell(tree) : undefined;
  const areaCells = chat === undefined ? indices : area === "chat" ? [chat] : indices.filter((index) => index !== chat);
  const [picked, setPicked] = useState<number>();
  const selected = picked !== undefined && areaCells.includes(picked) ? picked : (areaCells[0] ?? 0);
  // Without a bar the tabs hold both areas: picking one sets the area, so a thread opened later shows the chat again.
  const onArea = chat === undefined ? undefined : scope.onArea;
  const choices = onArea === undefined ? areaCells : indices;
  const pick = (index: number) => {
    setPicked(index);
    onArea?.(index === chat ? "chat" : "side");
  };
  useRevealCell(tree, tabbed, choices, pick, scope.workspaceId);
  // `g t` / `g T` step these tabs too (UI-095); the marker sits in the tabs container while there is one.
  const anchor = useRef<HTMLSpanElement>(null);
  useTabSteps(anchor, choices.map(String), String(selected), (id) => pick(Number(id)));
  const resize = (index: number, delta: number) => {
    setPreview(undefined);
    setOwn((previous) => withSizes(previous, key, resizeSizes(current, index, delta)));
  };
  // One tab per cell it may show (UI-154). The cells keep one place in the tree at every width and in every area, so
  // no widget loses its state (an unsaved file) when the tabs come or go.
  const strip = tabbed && choices.length > 1;
  const panels = useId();
  return (
    <div
      className={`omfp-view__${tree.kind}`}
      data-layout={tree.kind}
      data-path={path}
      data-tabbed={tabbed || undefined}
      data-boxes={(boxes && !tabbed) || undefined}
    >
      {strip && (
        <>
          <span ref={anchor} hidden />
          <CellTabs
            label={strings.shell.responsive.tabs(tree.kind, path)}
            cells={choices.map((index) => {
              const child = tree.children[index];
              return {
                index,
                title: child === undefined ? `${path}.${index}` : nodeTitle(child),
                panel: `${panels}-${index}`,
              };
            })}
            selected={selected}
            pick={pick}
          />
        </>
      )}
      {tree.children.map((child, index) => {
        const id = `${path}.${index}`;
        const before = shown?.[index - 1] ?? 1;
        const after = shown?.[index] ?? 1;
        const weight = tabbed ? undefined : grow(index);
        const panel = strip && choices.includes(index);
        // Tabs standing in for the areas keep their cells running, as the areas do.
        const live = onArea !== undefined;
        return (
          <Fragment key={keys[index]}>
            {resizable && index > 0 && !fixed(index - 1) && !fixed(index) && !gone(index - 1) && !gone(index) && (
              <Resizer
                orientation={tree.kind === "row" ? "vertical" : "horizontal"}
                label={layoutText.splitter(tree.kind, path, index)}
                value={(before / (before + after)) * 100}
                data-testid="splitter"
                data-path={path}
                data-index={index}
                onPreview={(delta) =>
                  setPreview(
                    delta === undefined ? undefined : { base: sizes, sizes: resizeSizes(current, index, delta) },
                  )
                }
                onResize={(delta) => resize(index, delta)}
                onReset={() => {
                  setPreview(undefined);
                  setOwn((previous) => withSizes(previous, key, undefined));
                }}
              />
            )}
            <div
              className={panel ? "omfp-view__cell omfp-focus-inset" : "omfp-view__cell"}
              hidden={(tabbed && index !== selected) || gone(index)}
              style={weight === undefined ? undefined : { flexGrow: weight }}
              {...(panel
                ? {
                    role: "tabpanel",
                    tabIndex: index === selected ? 0 : -1,
                    id: `${panels}-${index}`,
                    "aria-label": nodeTitle(child),
                  }
                : {})}
            >
              <Activity mode={panel && !live && index !== selected ? "hidden" : "visible"}>
                <Node tree={child} path={id} scope={scope} />
              </Activity>
            </div>
          </Fragment>
        );
      })}
    </div>
  );
}

/** The tab bar of a phone's cells (UI-204, UI-1734), labelled like a `tabs` container's; the cells stay outside it. */
function CellTabs({
  label,
  cells,
  selected,
  pick,
}: {
  label: string;
  cells: readonly { readonly index: number; readonly title: string; readonly panel: string }[];
  selected: number;
  pick: (index: number) => void;
}): ReactNode {
  const bar = useTabBar(String(selected));
  return (
    <Tabs className="omfp-view__cellbar" selectedKey={String(selected)} onSelectionChange={(key) => pick(Number(key))}>
      <div className="omfp-view__tabbar" ref={bar}>
        <TabList aria-label={label}>
          {cells.map(({ index, title, panel }) => (
            <Tab
              key={index}
              id={String(index)}
              data-testid="cell-tab"
              data-index={index}
              render={(props) => <div {...(props as ComponentProps<"div">)} aria-controls={panel} />}
            >
              {title}
            </Tab>
          ))}
        </TabList>
      </div>
    </Tabs>
  );
}

/** The node of `tree` (a view's root, path `0`) at the renderer's `path`; `undefined` when it has none there. */
function treeAt(tree: LayoutTree | undefined, path: string): LayoutTree | undefined {
  const [root, ...indices] = path.split(".");
  let node = root === "0" ? tree : undefined;
  for (const index of indices) {
    node = node === undefined || node.kind === "widget" ? undefined : node.children[Number(index)];
  }
  return node;
}

/** A tab's label: the node's `title` prop, else a widget's {@link widgetTitle}, a container's kind. */
function nodeTitle(tree: LayoutTree): string {
  if (typeof tree.props.title === "string") {
    return tree.props.title;
  }
  return tree.kind === "widget" ? widgetTitle(tree.name) : tree.kind;
}

/** A widget's title without a `title` prop: a built-in's own name, else its reference. */
export function widgetTitle(reference: string): string {
  return Object.hasOwn(text.widgetTitles, reference) ? (text.widgetTitles[reference] ?? reference) : reference;
}
