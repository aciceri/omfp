/**
 * The web bundle the daemon serves (D-41). It can change while the daemon runs: an update that only changes windows
 * swaps it. The bundles served before stay reachable by their hashed file names, since a window opened on one still
 * loads its later chunks, and the page itself of the one before (`/?previous`) is the way out of a broken window.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { releaseMark } from "../../../app/index-html.ts";

/** Bundles kept reachable besides the current one. */
const OLDER = 4;

export class WebBundles {
  /** The current bundle first, then the ones before it. */
  #dirs: readonly string[];
  readonly #listeners = new Set<() => void>();

  constructor(dir: string | undefined) {
    this.#dirs = dir === undefined ? [] : [dir];
  }

  /** The bundle new windows get; `undefined` when only the API is served. */
  get dir(): string | undefined {
    return this.#dirs[0];
  }

  get older(): readonly string[] {
    return this.#dirs.slice(1);
  }

  /** What the current bundle's page calls itself, as the windows on it know it; `null` for a bundle without a mark. */
  get mark(): string | null {
    if (this.dir === undefined) return null;
    const index = join(this.dir, "index.html");
    return existsSync(index) ? releaseMark(readFileSync(index, "utf8")) : null;
  }

  /** Serves `dir` to new windows from now on. */
  use(dir: string): void {
    this.#dirs = [dir, ...this.#dirs.filter((other) => other !== dir)].slice(0, OLDER + 1);
    for (const listener of this.#listeners) listener();
  }

  /** Keeps the files of `dir` reachable for windows opened before this daemon started. */
  keep(dir: string): void {
    if (!this.#dirs.includes(dir)) this.#dirs = [...this.#dirs, dir].slice(0, OLDER + 1);
  }

  onChange(listener: () => void): void {
    this.#listeners.add(listener);
  }
}
