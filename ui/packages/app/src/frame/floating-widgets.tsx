/**
 * Floating panels (UI-230, AGT-060): each panel of the current workspace's valid manifest floats over whatever view the
 * window shows, with a bar (grip, title, minimise, close) over its node and a resize corner. Panels open below the
 * view's top bars, side by side, then cascaded (UI-454); each keeps its box and minimised state per workspace and id
 * in this window. Closing one removes it from
 * `views.json` with `views.unmount` (UI-231); closing one an init file added hides it in this window (UI-261).
 */

import { IconButton } from "@omfp/kit";
import type { ViewsState } from "@omfp/protocol";
import type { ReactNode } from "react";
import { useEffect, useRef } from "react";
import { selectOpenedTab } from "../sdk/files.ts";
import {
  floatingWidgetKey,
  NO_FILE_TABS,
  OPEN_FILES,
  openWidgetTab,
  REVEAL_WIDGET,
  type RevealRequest,
  reportError,
  useHost,
  useViews,
  useWindowState,
  useWorkspaces,
  widgetTabId,
} from "../sdk/index.ts";
import { strings } from "../strings/index.ts";
import { containsReveal, hasMainSlot, tabsHold } from "../view/layout.ts";
import { PanelLayout, widgetTitle } from "../view/render.tsx";
import type { WidgetRegistry } from "../view/resolve.ts";
import type { ResolvedPanel, ResolvedView } from "../view/views.ts";
import { floatingControls, useFloatingBox } from "./floating-box.tsx";

const text = strings.shell.panels;

export interface FloatingWidgetsProps {
  readonly panels: readonly ResolvedPanel[];
  readonly workspaceId: string | undefined;
  readonly views: ViewsState | undefined;
  readonly registry: WidgetRegistry;
}

export function FloatingWidgets({ panels, workspaceId, views, registry }: FloatingWidgetsProps): ReactNode {
  if (workspaceId === undefined) {
    return null;
  }
  return panels.map((panel, index) => (
    <FloatingWidget
      key={panel.id}
      panel={panel}
      index={index}
      workspaceId={workspaceId}
      views={views}
      registry={registry}
    />
  ));
}

export interface RevealedWidgetProps extends FloatingWidgetsProps {
  readonly view: ResolvedView | undefined;
  /** Whether the frame shows the view on a phone, its rows and columns as tabs (UI-204). */
  readonly phone?: boolean | undefined;
}

/**
 * The widget of the window's latest reveal request (UI-274, UI-373) when neither the view nor a panel of the manifest
 * holds it: a closable tab of the view's `main` slot (with the open files, window-local per workspace, UI-373), else,
 * in a view without a `main` slot, a floating panel of this window only (`views.json` is not written); closing it
 * drops the request. A request for another workspace than the current one always floats, its widget given that
 * workspace as its `workspaceId` prop (UI-1782). While a `tabs` container holds the widget, the request waits for the
 * innermost one to select its tab and drop it: the containers show and select their tabs level by level, one inside a
 * tab not selected or a declared tab this window closed running only once that tab shows (UI-274, UI-1132). A request
 * the shown view held is dropped once it no longer holds it (another view shows), so it never floats there. A request
 * with an `instance` is held only by the node with that `instance` prop, and its tab or panel is that instance's,
 * rendered with it (UI-1105).
 */
export function RevealedWidget({
  view,
  panels,
  workspaceId,
  views,
  registry,
  phone = false,
}: RevealedWidgetProps): ReactNode {
  const app = useHost();
  const [request, setRequest] = useWindowState(REVEAL_WIDGET);
  const [, setOpened] = useWindowState(OPEN_FILES);
  const workspaces = useWorkspaces();
  const other =
    request?.workspaceId !== undefined && request.workspaceId !== workspaceId ? request.workspaceId : undefined;
  // The other workspace's views: its declared widgets (the flavor's among them) resolve against them.
  const otherViews = useViews(other);
  // With an `instance`, only the node of that instance holds it (UI-1105).
  const target = request === undefined || other !== undefined ? undefined : request;
  const held =
    target !== undefined &&
    ((view !== undefined && containsReveal(view.tree, target)) ||
      panels.some((panel) => containsReveal(panel.tree, target)));
  // A tabs container holding it drops the request once every tab around the widget is selected (`useRevealTab`).
  const inTabs =
    held &&
    target !== undefined &&
    ((view !== undefined && tabsHold(view.tree, target, phone)) ||
      panels.some((panel) => tabsHold(panel.tree, target)));
  // The request the shown view held last: dropped rather than floated or opened when that view goes.
  const heldBy = useRef<RevealRequest | undefined>(undefined);
  const tab = !held && other === undefined && workspaceId !== undefined && view !== undefined && hasMainSlot(view.tree);
  // Once the view's tabs showed it (their effects run first) or a tab of `main` opened it, the request is done: a later
  // view without the widget must not float it. The tab opens for every thread of the workspace and is selected for the
  // shown one only (UI-372).
  useEffect(() => {
    if (request === undefined) {
      return;
    }
    if (held) {
      heldBy.current = request;
      if (!inTabs) {
        setRequest(undefined);
      }
    } else if (heldBy.current === request) {
      setRequest(undefined);
    } else if (tab && workspaceId !== undefined) {
      setOpened((all) => ({
        ...all,
        [workspaceId]: openWidgetTab(all[workspaceId] ?? NO_FILE_TABS, request.reference, request.instance),
      }));
      selectOpenedTab(app, workspaceId, widgetTabId(request.reference, request.instance));
      setRequest(undefined);
    }
  }, [app, request, held, inTabs, tab, workspaceId, setOpened, setRequest]);
  // Another workspace's widget is that workspace's: its declarations, module and SDK scope (UI-1782).
  const host = other ?? workspaceId;
  if (request === undefined || host === undefined || held || tab || heldBy.current === request) {
    return null;
  }
  const { reference, instance } = request;
  // One panel per instance a reveal asked for (UI-1105), rendered with that `instance` prop.
  const title =
    instance === undefined
      ? widgetTitle(reference)
      : strings.shell.frame.instanceTitle(widgetTitle(reference), instance);
  const own = instance === undefined ? {} : { instance };
  const id = instance === undefined ? `reveal/${reference}` : `reveal/${reference}#${instance}`;
  const panel: ResolvedPanel =
    other === undefined
      ? {
          id,
          title,
          node: instance === undefined ? reference : [reference, own],
          tree: { kind: "widget", name: reference, props: own },
        }
      : {
          id: `${id}/${other}`,
          title: text.ofWorkspace(title, workspaces.get(other)?.name ?? other),
          node: [reference, { ...own, workspaceId: other }],
          tree: { kind: "widget", name: reference, props: { ...own, workspaceId: other } },
        };
  return (
    // Keyed by the panel: another instance (UI-1105) or workspace is another widget, never the last one's state.
    <FloatingWidget
      key={panel.id}
      panel={panel}
      index={panels.length}
      workspaceId={host}
      views={other === undefined ? views : otherViews}
      registry={registry}
      onClose={() => setRequest(undefined)}
    />
  );
}

interface FloatingWidgetProps {
  readonly panel: ResolvedPanel;
  /** Closes the panel; by default `views.unmount` removes it from `views.json` (UI-231). */
  readonly onClose?: () => void;
  /** Its place in id order: panels without a box of their own open side by side, then cascaded, by it (UI-454). */
  readonly index: number;
  readonly workspaceId: string;
  readonly views: ViewsState | undefined;
  readonly registry: WidgetRegistry;
}

function FloatingWidget({ panel, index, workspaceId, views, registry, onClose }: FloatingWidgetProps): ReactNode {
  const host = useHost();
  const box = useFloatingBox(floatingWidgetKey(workspaceId, panel.id), index);
  const { title } = panel;
  const controls = floatingControls(box, "floating-widget", {
    move: text.move(title),
    resize: text.resize(title),
    minimise: text.minimise(title),
    restore: text.restore(title),
  });
  const close = () => {
    if (onClose !== undefined) {
      onClose();
      return;
    }
    if (panel.init !== undefined) {
      host.init.closePanel(panel.id);
      return;
    }
    host.client
      .call("views.unmount", { workspaceId, id: panel.id })
      .catch((error: unknown) => reportError(host, error));
  };
  return (
    <section
      ref={box.root}
      className="omfp-floating-widget"
      aria-label={title}
      data-testid="floating-widget"
      data-panel={panel.id}
      data-minimised={box.panel.minimised ? "" : undefined}
      style={box.style}
    >
      <div className="omfp-floating-file__bar">
        {controls.grip}
        <span className="omfp-floating-file__title" data-testid="floating-widget-title">
          {title}
        </span>
        {controls.minimise}
        <IconButton label={text.close(title)} icon="×" onPress={close} data-testid="floating-widget-close" />
      </div>
      {/* Minimised, the widget stays mounted (its state too), hidden. */}
      <div className="omfp-floating-file__body" hidden={box.panel.minimised}>
        <PanelLayout id={panel.id} tree={panel.tree} registry={registry} workspaceId={workspaceId} views={views} />
      </div>
      {controls.resize}
    </section>
  );
}
