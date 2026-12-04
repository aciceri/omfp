/**
 * The workspace version (`ui/package.json`, ENV-071): what `omfp --version` prints and what desktop processes compare
 * when one hands a window to another, rather than Electron's app version (the desktop package's own, 0.1.0).
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";

/** The workspace version (ui/package.json). */
export function version(): string {
  const manifest = JSON.parse(readFileSync(resolve(import.meta.dirname, "../../../package.json"), "utf8")) as {
    version?: string;
  };
  return manifest.version ?? "0.0.0";
}
