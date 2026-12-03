import { app } from "electron";

/** Chromium switches a shell process passes on to the shell processes it starts: the display platform. */
const INHERITED = ["ozone-platform", "ozone-platform-hint"];

/**
 * The command line of another process of this shell (the tray, a window) with `args`: Electron as the `omfp` command
 * named it (`OMFP_ELECTRON`, nixpkgs' wrapper with its environment), else this executable.
 */
export function selfCommand(args: string[]): [string, string[]] {
  const switches = INHERITED.filter((name) => app.commandLine.hasSwitch(name)).map(
    (name) => `--${name}=${app.commandLine.getSwitchValue(name)}`,
  );
  const electron = (process.defaultApp && process.env.OMFP_ELECTRON) || process.execPath;
  return [electron, [...switches, ...(process.defaultApp ? [app.getAppPath()] : []), ...args]];
}
