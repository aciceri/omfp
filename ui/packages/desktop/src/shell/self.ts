import { join } from "node:path";
import { app } from "electron";

/** Chromium switches a shell process passes on to the shell processes it starts: the display platform. */
const INHERITED = ["ozone-platform", "ozone-platform-hint"];

/**
 * The command line of another process of this shell (the tray, a window) with `args`: Electron as the `omfp` command
 * named it (`OMFP_ELECTRON`: nixpkgs' wrapper with its environment, or a release package's packaged Electron with
 * `OMFP_ELECTRON_PACKAGED`, e.g. the Flatpak's through zypak), else this executable.
 */
export function selfCommand(args: string[]): [string, string[]] {
  const switches = INHERITED.filter((name) => app.commandLine.hasSwitch(name)).map(
    (name) => `--${name}=${app.commandLine.getSwitchValue(name)}`,
  );
  const named = process.defaultApp || process.env.OMFP_ELECTRON_PACKAGED === "1";
  const electron = (named && process.env.OMFP_ELECTRON) || process.execPath;
  return [electron, [...switches, ...(process.defaultApp ? [app.getAppPath()] : []), ...args]];
}

/**
 * Puts this process's Chromium profile (web storage, caches, preferences, crash dumps) in `dir` (UI-1101), never in
 * Electron's default `~/.config/<app name>`, which is omfp's config folder. Before the app is ready.
 */
export function useProfile(dir: string): void {
  app.setPath("userData", dir);
  app.setPath("sessionData", dir);
  app.setPath("crashDumps", join(dir, "Crashpad"));
}
