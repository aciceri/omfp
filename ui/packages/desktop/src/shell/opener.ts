/**
 * The system's opener of the URLs the shell does not show itself (DMN-182, UI-380, UI-218): on Linux the desktop
 * portal's `OpenURI`, which starts the user's handler in the session's own environment and lets the compositor raise
 * it; without a session bus or portal (and on macOS) Electron's `shell.openExternal`, which on Linux runs `xdg-open` in
 * this process's environment — whatever started the shell (a dev shell, a service with an `XDG_DATA_HOME` of its own,
 * X11 forced) — so the handler it starts may never reach the user's session.
 */

import { shell } from "electron";
import { note } from "../daemon.ts";
import { openUri } from "../portal.ts";
import { cannotOpen } from "./policy.ts";

export function openExternal(url: string): void {
  const portal = process.platform === "linux" ? openUri(url) : Promise.resolve(false);
  void portal.then((opened) => {
    if (!opened) shell.openExternal(url).catch((error: unknown) => note(cannotOpen(url, error)));
  });
}
