/**
 * omfp's default places (D-40, DMN-1410): the data directory `$XDG_DATA_HOME/omfp` and the config folder
 * `$XDG_CONFIG_HOME/omfp`, each falling back to `~/.local/share/omfp` and `~/.config/omfp` when its variable is unset,
 * empty or not an absolute path (as the XDG Base Directory specification says); the workspaces root is `~/.omfp`. The
 * desktop's `omfp` command computes the same places (`desktop/src/daemon.ts`).
 */

import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

/** The environment variables the places read. */
export type PlacesEnv = Readonly<Record<string, string | undefined>>;

/** `$<variable>`, else `<home>/<fallback>`: an XDG base directory. */
function base(env: PlacesEnv, variable: string, home: string, fallback: string[]): string {
  const value = env[variable];
  return value !== undefined && isAbsolute(value) ? value : join(home, ...fallback);
}

/** The default data directory: `$XDG_DATA_HOME/omfp`, else `~/.local/share/omfp`. */
export function defaultDataDir(env: PlacesEnv = process.env, home = homedir()): string {
  return join(base(env, "XDG_DATA_HOME", home, [".local", "share"]), "omfp");
}

/** The default config folder: `$XDG_CONFIG_HOME/omfp`, else `~/.config/omfp`. */
export function defaultConfigDir(env: PlacesEnv = process.env, home = homedir()): string {
  return join(base(env, "XDG_CONFIG_HOME", home, [".config"]), "omfp");
}

/** The default workspaces root: `~/.omfp`. */
export function defaultHome(home = homedir()): string {
  return join(home, ".omfp");
}
