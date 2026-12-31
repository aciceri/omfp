/**
 * Where the window was (UI-1102): the selected thread, else the workspace of its draft thread, kept in `localStorage`
 * as {@link LAST_PLACE}, so a window opening without launch parameters (a reload, omfp restarted) opens there again.
 * With the views chosen per thread (UI-367) and the tabs selected per thread (UI-372), both already kept, the window
 * comes back to the view and tabs it showed, the draft thread's view too. A thread or workspace the daemon no longer has opens nothing.
 *
 * All windows share that storage, so each also keeps its own place in its `sessionStorage` (UI-2111): a reload comes
 * back to this window's chat, not to the one chosen last in another window.
 */

import { INDEX_TOPIC } from "@omfp/protocol";
import type { OmfpHost } from "./host.tsx";
import { DRAFT_THREAD, SELECTED_THREAD } from "./keys.ts";
import { LAUNCHING } from "./launch.ts";
import { type KeyValueStorage, windowKey } from "./window-store.ts";

/** A selected thread, or the workspace whose draft thread the window showed. */
export type Place = { readonly thread: string } | { readonly workspace: string };

function decodePlace(stored: unknown): Place | undefined {
  if (typeof stored !== "object" || stored === null) {
    return undefined;
  }
  const { thread, workspace } = stored as { thread?: unknown; workspace?: unknown };
  if (typeof thread === "string" && thread !== "") {
    return { thread };
  }
  return typeof workspace === "string" && workspace !== "" ? { workspace } : undefined;
}

/** The window's last place, persisted (UI-1102). */
export const LAST_PLACE = windowKey<Place | undefined>("lastPlace", undefined, decodePlace);

/** The `sessionStorage` key of this window's own place (UI-2111). */
export const OWN_PLACE = "omfp.place";

/** The place `own`, the window's `sessionStorage`, holds; `undefined` for none or one that does not parse. */
function ownPlace(own: KeyValueStorage | undefined): Place | undefined {
  const stored = own?.getItem(OWN_PLACE) ?? null;
  if (stored === null) {
    return undefined;
  }
  try {
    return decodePlace(JSON.parse(stored));
  } catch {
    return undefined;
  }
}

/** The window's place now; `undefined` with neither a selected thread nor a draft thread. */
function placeOf(host: OmfpHost): Place | undefined {
  const thread = host.window.get(SELECTED_THREAD);
  if (thread !== undefined) {
    return { thread };
  }
  const draft = host.window.get(DRAFT_THREAD);
  return draft === undefined ? undefined : { workspace: draft.workspaceId };
}

function samePlace(a: Place | undefined, b: Place): boolean {
  return (
    a !== undefined &&
    ("thread" in a ? "thread" in b && a.thread === b.thread : "workspace" in b && a.workspace === b.workspace)
  );
}

/**
 * Keeps {@link LAST_PLACE} following the window's selection, starting with the current one (a launch's thread is
 * selected before this runs); returns the function that stops it. `own` is the window's `sessionStorage` and `tell`
 * hears each new place (the iOS app, UI-2112).
 */
export function followPlace(host: OmfpHost, own?: KeyValueStorage, tell?: (place: Place) => void): () => void {
  let latest: Place | undefined;
  const record = () => {
    const place = placeOf(host);
    if (place === undefined || samePlace(latest, place)) {
      return;
    }
    latest = place;
    own?.setItem(OWN_PLACE, JSON.stringify(place));
    host.window.set(LAST_PLACE, place);
    tell?.(place);
  };
  record();
  const stops = [host.window.subscribe(SELECTED_THREAD, record), host.window.subscribe(DRAFT_THREAD, record)];
  return () => {
    for (const stop of stops) {
      stop();
    }
  };
}

/**
 * Opens the window on its last place (UI-1102): the thread at once, the workspace's draft thread once the live index
 * lists the workspace; the shell waits for their views as a launch's does (UI-223). Once the index is live, a thread
 * or workspace it lacks is let go. The place in `own`, the window's `sessionStorage`, comes first (UI-2111).
 */
export function restorePlace(host: OmfpHost, own?: KeyValueStorage): void {
  const place = ownPlace(own) ?? host.window.get(LAST_PLACE);
  if (place === undefined) {
    return;
  }
  host.window.set(LAUNCHING, true);
  const cached = "workspace" in place && host.launchCache?.workspace(place.workspace) === place.workspace;
  if ("thread" in place) {
    host.window.set(SELECTED_THREAD, place.thread);
  } else if (cached) {
    host.window.set(DRAFT_THREAD, { workspaceId: place.workspace });
  }
  const settle = (): boolean => {
    const snapshot = host.frames.getSnapshot();
    if (snapshot.topics.find((state) => state.topic === INDEX_TOPIC)?.sync.kind !== "live") {
      return false;
    }
    if ("thread" in place) {
      if (!snapshot.index.threads.has(place.thread)) {
        if (host.window.get(SELECTED_THREAD) === place.thread) {
          host.window.set(SELECTED_THREAD, undefined);
        }
        host.window.set(LAUNCHING, false);
      }
    } else if (snapshot.index.workspaces.has(place.workspace)) {
      // The user may have chosen something else meanwhile.
      // Not through `openDraft`, whose new draft drops the draft's view: the restored draft keeps the view it showed.
      if (placeOf(host) === undefined) {
        host.window.set(DRAFT_THREAD, { workspaceId: place.workspace });
      } else {
        host.window.set(LAUNCHING, false);
      }
    } else {
      if (cached && host.window.get(DRAFT_THREAD)?.workspaceId === place.workspace) {
        host.window.set(DRAFT_THREAD, undefined);
      }
      host.window.set(LAUNCHING, false);
    }
    return true;
  };
  if (settle()) {
    return;
  }
  const stop = host.frames.subscribe(() => {
    if (settle()) {
      stop();
    }
  });
}
