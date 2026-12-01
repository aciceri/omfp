/**
 * `view.app` (`:app`, UI-1010): takes the window to the shown view's app, `/app/<workspace id>/<view>?name=<title>`
 * (UI-1008), where the browser installs that view as an app of its own; not offered in a window that already is one.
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
  useCommand({
    id: "view.app",
    title: strings.shell.commands.viewApp,
    aliases: ["app"],
    enabled: () =>
      view !== undefined && currentWorkspaceId(host) !== undefined && host.window.get(APP_VIEW) === undefined,
    run: () => {
      const workspace = currentWorkspaceId(host);
      if (view !== undefined && workspace !== undefined) {
        navigate(appPath({ workspace, view: view.id }, view.title));
      }
    },
  });
  return null;
}
