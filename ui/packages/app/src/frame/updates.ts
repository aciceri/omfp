/**
 * The page's side of an update (UI-1870): which build this window runs, and how it moves to the one the daemon serves.
 * What was typed and not sent goes along (UI-1872, UI-2123).
 */

import { isObject } from "@omfp/core";
import { MAX_FRAME_BYTES } from "@omfp/protocol";
import { PREVIOUS_PAGE, pageMark } from "../../index-html.ts";
import { type OmfpHost, reportError } from "../sdk/index.ts";
import { DRAFT_CREATING, pendingReads } from "../sdk/keys.ts";
import { strings } from "../strings/index.ts";
import { installSnapshot, readSnapshot, snapshot, unchanged } from "./draft-snapshot.ts";
import { type DraftStorage, STASH, type StoredDrafts, TICKET } from "./draft-storage.ts";

/** A query parameter the service worker does not know, so it leaves the page to the network (UI-1600). */
const UPDATED = "updated";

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

/** Whether something typed here was not sent. */
export function hasDrafts(host: OmfpHost): boolean {
  return (
    host.window.get(DRAFT_CREATING) || pendingReads(host.window).length > 0 || snapshot(host.window).drafts.length > 0
  );
}

/** Only an approved explanation reaches the banner. Native errors belong to the immediate caller. */
export class ReloadFailure extends Error {
  readonly reason:
    | "saveFailed"
    | "changed"
    | "loginChanged"
    | "attachments"
    | "starting"
    | "earlierDraft"
    | "reloadFailed";
  constructor(reason: ReloadFailure["reason"], cause?: unknown) {
    super(strings.shell.updates[reason], { cause });
    this.reason = reason;
  }
}

async function waitForFiles(reads: readonly Promise<boolean>[]): Promise<void> {
  const timeout = Promise.withResolvers<never>();
  const timer = setTimeout(() => timeout.reject(new ReloadFailure("attachments")), 8000);
  try {
    const results = await Promise.race([Promise.all(reads), timeout.promise]);
    if (results.includes(false)) throw new ReloadFailure("attachments");
  } finally {
    clearTimeout(timer);
  }
}

/** Read before mounting the composer. If the database transaction fails, keep the ticket for a later attempt. */
export async function restoreDrafts(host: OmfpHost, storage: DraftStorage): Promise<void> {
  const { tab, device, current, login } = storage;
  try {
    if (!current()) return;
    const tickets = tab.getItem(TICKET) !== null ? tab : (storage.phone ?? tab);
    const id = tickets.getItem(TICKET);
    let value: unknown;
    if (id !== null) {
      try {
        value = await device.take(id);
      } catch {
        if (current()) reportError(host, strings.shell.updates.readFailed);
        return;
      }
      if (!current() || tickets.getItem(TICKET) !== id) return;
      tickets.removeItem(TICKET);
    } else {
      const raw = tab.getItem(STASH);
      if (raw === null) return;
      tab.removeItem(STASH);
      if (raw.length > MAX_FRAME_BYTES) throw new Error("The tab's draft exceeds the supported size.");
      value = JSON.parse(raw);
    }
    // Only the original tab format predates sign-in generations.
    if (isObject(value) && (id !== null || "login" in value) && value.login !== login) return;
    installSnapshot(host.window, readSnapshot(value));
  } catch {
    reportError(host, strings.shell.updates.restoreFailed);
  }
}

/** Keep the backwards-compatible tab format for text and as a fallback without IndexedDB. */
function saveInTab(storage: DraftStorage, kept: StoredDrafts): void {
  const encoded = JSON.stringify(kept);
  if (encoded.length > MAX_FRAME_BYTES) throw new Error("The draft is too large for the tab fallback.");
  storage.tab.setItem(STASH, encoded);
}

async function saveAndLeave(host: OmfpHost, storage: DraftStorage, leave: () => void): Promise<void> {
  const { tab, device, current, login } = storage;
  // Include edits made while saving. Continuous typing should leave the composer open.
  for (let attempt = 0; attempt < 3; attempt++) {
    const reads = pendingReads(host.window);
    if (reads.length) await waitForFiles(reads);
    if (pendingReads(host.window).length) continue;
    if (host.window.get(DRAFT_CREATING)) throw new ReloadFailure("starting");
    const before = snapshot(host.window);
    const stillCurrent = () =>
      !host.window.get(DRAFT_CREATING) && pendingReads(host.window).length === 0 && unchanged(before, host.window);
    if (!before.thread && before.drafts.length === 0) return leave();
    if (!current()) throw new ReloadFailure("loginChanged");
    const phone = storage.phone;
    const tickets = phone ?? tab;
    // A previous restore failed before the device could hand back its copy. Keep that copy retryable.
    if (tab.getItem(TICKET) !== null || phone?.getItem(TICKET)) {
      if (before.drafts.length === 0) return leave();
      throw new ReloadFailure("earlierDraft");
    }
    let kept: StoredDrafts;
    try {
      kept = Object.freeze({ ...readSnapshot(before), login });
    } catch (error) {
      throw new ReloadFailure("saveFailed", error);
    }
    const onDevice = phone !== undefined || kept.drafts.some(([, draft]) => draft.images.length > 0);
    let id: string | undefined;
    try {
      if (onDevice) id = await device.save(kept);
      else saveInTab(storage, kept);
    } catch (first) {
      if (!current()) throw new ReloadFailure("loginChanged", first);
      if (!stillCurrent()) continue;
      try {
        if (onDevice) saveInTab(storage, kept);
        else id = await device.save(kept);
      } catch (second) {
        throw new ReloadFailure("saveFailed", new AggregateError([first, second], "Both local draft stores failed."));
      }
    }
    if (id !== undefined && !stillCurrent()) {
      await device.drop(id);
      continue;
    }
    let reason: ReloadFailure["reason"] = "saveFailed";
    try {
      if (!current()) throw new ReloadFailure("loginChanged");
      if (id !== undefined) tickets.setItem(TICKET, id);
      reason = "reloadFailed";
      return leave();
    } catch (error) {
      if (error instanceof ReloadFailure) reason = error.reason;
      try {
        if (id === undefined) tab.removeItem(STASH);
        else {
          if (tickets.getItem(TICKET) === id) tickets.removeItem(TICKET);
          await device.drop(id);
        }
      } catch (cleanup) {
        throw new ReloadFailure(
          reason,
          new AggregateError([error, cleanup], "The reload and draft cleanup both failed."),
        );
      }
      throw error instanceof ReloadFailure ? error : new ReloadFailure(reason, error);
    }
  }
  throw new ReloadFailure("changed");
}

/** The updates of a browser's page. `takeOver` lets the new service worker take the page first. */
export function browserUpdates(page: {
  readonly document: Pick<Document, "querySelector" | "visibilityState" | "addEventListener" | "removeEventListener">;
  readonly location: Pick<Location, "href" | "replace">;
  readonly history: Pick<History, "replaceState" | "state">;
  readonly storage: DraftStorage;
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
      await saveAndLeave(host, page.storage, () => {
        const url = new URL(page.location.href);
        url.searchParams.delete(PREVIOUS_PAGE);
        url.searchParams.set(UPDATED, "1");
        page.location.replace(url.href);
      });
    },
  };
}
