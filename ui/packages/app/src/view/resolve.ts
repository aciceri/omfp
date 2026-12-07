/**
 * What a widget reference of a view renders (AGT-010, AGT-022, UI-1120): a built-in component, a workspace or user
 * widget module, or nothing (an unknown reference shows an error in its place).
 */

import type { ViewsState, WidgetInfo } from "@omfp/protocol";
import type { WidgetComponent } from "../sdk/index.ts";

/** The built-in `omfp:*` widgets by reference. */
export type WidgetRegistry = ReadonlyMap<string, WidgetComponent>;

export type ResolvedWidget =
  | { readonly kind: "builtin"; readonly component: WidgetComponent }
  /** A widget folder the daemon serves (its `entry` is `null` when the folder has none). */
  | { readonly kind: "module"; readonly widget: WidgetInfo }
  /** A workspace widget while the workspace's views state has not arrived yet. */
  | { readonly kind: "pending" }
  | { readonly kind: "missing" };

const BUILTIN = "omfp:";
const WORKSPACE = "./widgets/";

/** The widget `name` of `widgets` (a views state's list, or the user's). */
function folder(widgets: readonly WidgetInfo[], name: string): WidgetInfo | undefined {
  return widgets.find((widget) => widget.name === name);
}

/** The scope a module widget is served under (DMN-972, DMN-1290): `user` for the user's widgets. */
export const USER_SCOPE = "user";

/**
 * Resolves `reference` in the workspace `workspaceId` with its views state (`undefined` until it arrives) and the
 * widgets the user's init file declares in the user host (`user`, the index's `widgets`, UI-1120): `omfp:<name>` is the
 * workspace widget `<name>` when the workspace declares one (AGT-022), else the user's, else the built-in;
 * `./widgets/<name>` and a bare `<name>` the widget the workspace declares (`ctx.widgets.define`, UI-902), else the
 * user's. The user's widgets so render the user's views standing in without a workspace or before its own arrive
 * (UI-100), and a workspace whose host is loading.
 */
export function resolveWidget(
  reference: string,
  workspaceId: string | undefined,
  views: Pick<ViewsState, "widgets"> | undefined,
  registry: WidgetRegistry,
  user: readonly WidgetInfo[] = [],
): ResolvedWidget {
  if (reference.startsWith(BUILTIN)) {
    const name = reference.slice(BUILTIN.length);
    const override = (views === undefined ? undefined : folder(views.widgets, name)) ?? folder(user, name);
    if (override !== undefined) {
      return { kind: "module", widget: override };
    }
    const component = registry.get(reference);
    return component === undefined ? { kind: "missing" } : { kind: "builtin", component };
  }
  const name = reference.startsWith(WORKSPACE)
    ? reference.slice(WORKSPACE.length)
    : reference.includes(":") || reference.includes("/")
      ? ""
      : reference;
  if (name === "") {
    return { kind: "missing" };
  }
  const widget = (views === undefined ? undefined : folder(views.widgets, name)) ?? folder(user, name);
  if (widget !== undefined) {
    return { kind: "module", widget };
  }
  return workspaceId !== undefined && views === undefined ? { kind: "pending" } : { kind: "missing" };
}

/**
 * The scope `widget`'s module is imported from: `user` for the user's widgets, and for a workspace widget that is the
 * same module as the user's of its name (same version and entry: the same files, e.g. the flavor's widgets, which the
 * user's init file declares in both hosts), else the workspace's id. A window showing the user's widget before the
 * workspace's views arrive so keeps the module it imported, and the widget its state, instead of remounting it from
 * another URL once they do (UI-1121).
 */
export function widgetScope(
  widget: WidgetInfo,
  workspaceId: string | undefined,
  user: readonly WidgetInfo[] = [],
): string | undefined {
  if (widget.source === "user") {
    return USER_SCOPE;
  }
  const same = user.some(
    (mine) => mine.name === widget.name && mine.version === widget.version && mine.entry === widget.entry,
  );
  return same ? USER_SCOPE : workspaceId;
}

/**
 * The URL of a widget's entry (DMN-972): `<widgetBase>/<scope>/<name>/<version>/<entry>` (`scope` the workspace id, or
 * `user` for the user's widgets, {@link widgetScope}), the entry (a path)
 * encoded segment by segment so the browser resolves its relative imports like on disk (UI-903).
 */
export function widgetUrl(widgetBase: string, scope: string, widget: WidgetInfo, entry: string): string {
  const path = entry.split("/").map(encodeURIComponent).join("/");
  return `${widgetModulePath(widgetBase, scope, widget)}${encodeURIComponent(widget.version)}/${path}`;
}

/** What every URL of a widget's modules starts with, whatever the version: `<widgetBase>/<scope>/<name>/`
 * (stacks naming it are the widget's, AGT-026). */
export function widgetModulePath(widgetBase: string, scope: string, widget: WidgetInfo): string {
  return `${widgetBase}/${encodeURIComponent(scope)}/${encodeURIComponent(widget.name)}/`;
}
