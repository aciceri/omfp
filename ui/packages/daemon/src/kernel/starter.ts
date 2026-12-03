/**
 * The starter `init.ts` (#396): what the command line (`main.ts`) writes as the user's init file on the first run, when
 * the config folder has none and `--user-init` names no other. It loads the default flavor (`@omfp/flavor`: the
 * threads column, the keys, the look, the ready widgets, the web and GitHub URIs) and the browser plugin
 * (`@omfp/browser`); dropping a line drops that part, and the file is the user's to change from then on. A daemon
 * started otherwise (an embedder, a test, `--user-init`) writes nothing: without an init file the window is the core.
 */

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** The starter init file. */
export const STARTER_INIT = `// omfp's init file: a cordis plugin the daemon loads daemon-wide and in every workspace (omfp://docs/init).
// Edit it, then run :reload-init. Without the flavor, omfp is its core alone: the chat and the : line.
import type { Context } from "@omfp/daemon/workspace";
import browser from "@omfp/browser";
import flavor from "@omfp/flavor";

export default (ctx: Context) => {
  // The default flavor: threads column, keys, look, widgets, https:// pr:// issue:// for agents (omfp://docs/flavor).
  ctx.plugin(flavor);
  // A browser the agents drive (needs Chromium on PATH).
  ctx.plugin(browser);
};
`;

/** Writes {@link STARTER_INIT} to `file` unless it exists; whether it wrote it. */
export function writeStarterInit(file: string): boolean {
  if (existsSync(file)) return false;
  mkdirSync(dirname(file), { recursive: true });
  try {
    writeFileSync(file, STARTER_INIT, { flag: "wx" });
  } catch (error) {
    // Written meanwhile by someone else: theirs stays.
    if (error instanceof Error && "code" in error && error.code === "EEXIST") return false;
    throw error;
  }
  return true;
}
