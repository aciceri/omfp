/**
 * Shared release-mark state for the frame (UI-1870, UI-2190): lets module loaders tell whether this window's HTML
 * bundle (`<meta name="omfp-release">`) still matches the daemon's served bundle, so an outdated window (or one
 * reconnecting across a daemon restart before `index` confirms the new release) never imports modules compiled
 * against a newer `omfp/sdk` or `omfp/kit`.
 */

import { INDEX_TOPIC, type ReleaseStatus } from "@omfp/protocol";
import { createContext, useContext } from "react";
import type { Snapshot } from "./frame-store.ts";
import { useSnapshot } from "./hooks.ts";
import { indexLive } from "./launch-cache.ts";

/** The build mark this window's page was opened with (`Updates.mark`), or `null` when unmarked. */
export const PageMarkScope = createContext<string | null>(null);

/** Reads the build mark this window's page was opened with, or `null` when unmarked. */
export function usePageMark(): string | null {
  return useContext(PageMarkScope);
}

/** Whether the daemon serves a different web bundle than the page carrying `mark`. */
export function isPageOutdated(mark: string | null, release: ReleaseStatus | null): boolean {
  const served = release?.web ?? null;
  return mark !== null && served !== null && served !== mark;
}

/** Minimal model/snapshot shape checked for live module compatibility. */
type ReleaseSnapshot = Pick<Snapshot, "index" | "topics">;

function hasLiveIndex(snapshot: ReleaseSnapshot): boolean {
  return snapshot.topics.some((topic) => topic.topic === INDEX_TOPIC && topic.sync.kind === "live");
}

/**
 * Whether live ES module imports from the daemon must wait for a matching release:
 * - `false` when the page carries no build mark (`mark === null`, e.g. dev/tests without `updates`);
 * - `true` while `index` is not yet `live` on the current connection (between `system.hello` and the reconnected
 *   daemon's `index` snapshot, `widgetBase` already points at the new daemon while `index.release` still holds the
 *   previous mark);
 * - `true` whenever `index.release.web` differs from `mark`.
 */
export function liveModulesBlocked(mark: string | null, snapshot: ReleaseSnapshot): boolean {
  if (mark === null) return false;
  if (!hasLiveIndex(snapshot)) return true;
  return isPageOutdated(mark, snapshot.index.release);
}

/** Live release compatibility for the current frame. */
export function useReleaseGate(): { readonly blocked: boolean; readonly outdated: boolean } {
  const mark = usePageMark();
  const live = useSnapshot(indexLive);
  const release = useSnapshot((snapshot) => snapshot.index.release);
  if (mark === null) return { blocked: false, outdated: false };
  const outdated = live && isPageOutdated(mark, release);
  return { blocked: !live || outdated, outdated };
}
