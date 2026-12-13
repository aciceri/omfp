/**
 * `view.app` (`:app`, UI-1010): takes the window to the shown view's app, `/app/<workspace id>/<view>?name=<title>`
 * (UI-1008), where the browser installs that view as an app of its own; `view.appFull` (`:app-full`, UI-1021) to its
 * full app, the same path with `full=1`. Neither is offered in a window that already is an app.
 */

import type { ReactNode } from "react";
import { currentWorkspaceId, useCommand, useHost } from "../sdk/index.ts";
import { APP_VIEW } from "../sdk/launch.ts";
import { strings } from "../strings/index.ts";
import { appPath } from "../vm/launch.ts";

const goTo = (path: string) => window.location.assign(path);

export function ViewAppCommand({
  view,
  navigate = goTo,
}: {
  /** The view the window shows. */
  view: { readonly id: string; readonly title: string } | undefined;
  /** Loads `path` in the window; `location.assign` by default. */
  navigate?: (path: string) => void;
}): ReactNode {
  const host = useHost();
  const enabled = () =>
    view !== undefined && currentWorkspaceId(host) !== undefined && host.window.get(APP_VIEW) === undefined;
  const open = (mode: "plain" | "full" | "standalone") => {
    const workspace = currentWorkspaceId(host);
    if (view !== undefined && workspace !== undefined) {
      const route = { workspace, view: view.id };
      navigate(
        appPath(
          mode === "standalone" ? { ...route, standalone: true } : mode === "full" ? { ...route, full: true } : route,
          view.title,
        ),
      );
    }
  };
  useCommand({
    id: "view.app",
    title: strings.shell.commands.viewApp,
    aliases: ["app"],
    enabled,
    run: () => open("plain"),
  });
  useCommand({
    id: "view.appFull",
    title: strings.shell.commands.viewAppFull,
    aliases: ["app-full"],
    enabled,
    run: () => open("full"),
  });
  useCommand({
    id: "view.appStandalone",
    title: strings.shell.standalone.open,
    aliases: ["app-standalone"],
    enabled,
    run: () => open("standalone"),
  });
  return null;
}
