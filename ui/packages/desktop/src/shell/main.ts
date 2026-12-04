/**
 * The desktop shell's main process (Electron; Node strips the types, no build step): `desktop [options] [-- <daemon
 * args>]` opens a window (`desktop.ts`), `tray <daemon args>` runs the daemon under the tray icon (`tray.ts`). The
 * `omfp` command (`../cli.ts`) starts it as `electron ui/packages/desktop <mode> …`.
 */

import { join } from "node:path";
import { app } from "electron";
import { defaultDataDir, note } from "../daemon.ts";
import { runDesktop } from "./desktop.ts";
import { useProfile } from "./self.ts";
import { runTray } from "./tray.ts";

// `electron [switches] <app dir> <args>` in development, `<packaged app> <args>` once packaged.
const given = process.argv.slice(1);
const [mode, ...args] = process.defaultApp ? given.slice(given.findIndex((arg) => !arg.startsWith("--")) + 1) : given;
app.setName("omfp");
// X11's WM_CLASS and Wayland's app id come from the desktop file's name (Electron's default is `electron`).
app.setDesktopName("omfp.desktop");
// Until a mode names its own (per data directory), even on a path that fails before: never `~/.config/omfp`.
useProfile(join(defaultDataDir(), "electron"));

const run =
  mode === "tray" ? runTray(args) : runDesktop(mode === "desktop" ? args : [mode ?? "", ...args].filter(Boolean));
run.then(
  (code) => app.exit(code),
  (error: unknown) => {
    note(`omfp ${mode === "tray" ? "daemon" : "desktop"}: ${error instanceof Error ? error.message : String(error)}`);
    app.exit(1);
  },
);
