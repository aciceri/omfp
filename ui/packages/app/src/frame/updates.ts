/**
 * The page's side of an update (UI-1870): which build this window runs, and how it moves to the one the daemon serves.
 * What was typed and not sent goes along (UI-1872).
 */

import { isObject } from "@omfp/core";
import { PREVIOUS_PAGE, pageMark } from "../../index-html.ts";
import type { OmfpHost } from "../sdk/index.ts";
import { DRAFT_THREAD, type Draft } from "../sdk/keys.ts";
import { windowKey } from "../sdk/window-store.ts";
import { isEmpty } from "../vm/composer.ts";

/** A query parameter the service worker does not know, so it leaves the page to the network (UI-1600). */
const UPDATED = "updated";
const STASH = "omfp.stash";
const DRAFTS = "draft/";

/** How this window gets to another build. */
export interface Updates {
  /** This window's build; `null` when it carries no mark. */
  readonly mark: string | null;
  /** The window shows the version before on purpose, through the way out of a broken one (UI-1874). */
  readonly previous: boolean;
  /** This page came from {@link Updates.reload}. */
  readonly arrived: boolean;
  readonly hidden: () => boolean;
  /** Calls `listener` whenever the window hides or shows; returns the function that stops it. */
  readonly onVisibility: (listener: () => void) => () => void;
  /** Loads the page the daemon serves now, keeping what was typed; rejects, staying here, when that does not fit. */
  readonly reload: (host: OmfpHost) => Promise<void>;
}

function drafts(host: OmfpHost): (readonly [string, Draft])[] {
  return host.window
    .entries(DRAFTS)
    .map(([name, value]) => [name, value as Draft] as const)
    .filter(([, draft]) => !isEmpty(draft) || draft.pastes.length > 0);
}

/** Whether something typed here was not sent. */
export function hasDrafts(host: OmfpHost): boolean {
  return drafts(host).length > 0;
}

/** Puts what {@link browserUpdates} kept back into the window, once. */
export function restoreDrafts(host: OmfpHost, storage: Pick<Storage, "getItem" | "removeItem">): void {
  const kept = storage.getItem(STASH);
  if (kept === null) return;
  storage.removeItem(STASH);
  // Written by this page's own previous load, in the same tab.
  const value: unknown = JSON.parse(kept);
  if (!isObject(value) || !Array.isArray(value.drafts)) return;
  for (const [name, draft] of value.drafts as [string, Draft][]) {
    host.window.set(windowKey<Draft | undefined>(name, undefined), draft);
  }
  if (isObject(value.thread)) host.window.set(DRAFT_THREAD, value.thread as unknown as typeof DRAFT_THREAD.initial);
}

/** The updates of a browser's page. `takeOver` lets the new service worker take the page first. */
export function browserUpdates(page: {
  readonly document: Pick<Document, "querySelector" | "visibilityState" | "addEventListener" | "removeEventListener">;
  readonly location: Pick<Location, "href" | "replace">;
  readonly history: Pick<History, "replaceState" | "state">;
  readonly storage: Pick<Storage, "setItem">;
  readonly takeOver: () => Promise<void>;
}): Updates {
  const { document } = page;
  const here = new URL(page.location.href);
  const arrived = here.searchParams.has(UPDATED);
  if (arrived) {
    here.searchParams.delete(UPDATED);
    page.history.replaceState(page.history.state, "", here.href);
  }
  return {
    mark: pageMark(document),
    previous: here.searchParams.has(PREVIOUS_PAGE),
    arrived,
    hidden: () => document.visibilityState === "hidden",
    onVisibility: (listener) => {
      document.addEventListener("visibilitychange", listener);
      return () => document.removeEventListener("visibilitychange", listener);
    },
    reload: async (host) => {
      await page.takeOver();
      const kept = drafts(host);
      if (kept.length > 0) {
        page.storage.setItem(STASH, JSON.stringify({ drafts: kept, thread: host.window.get(DRAFT_THREAD) }));
      }
      const url = new URL(page.location.href);
      url.searchParams.delete(PREVIOUS_PAGE);
      url.searchParams.set(UPDATED, "1");
      page.location.replace(url.href);
    },
  };
}
