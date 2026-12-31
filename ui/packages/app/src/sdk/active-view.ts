/**
 * The view a window shows per thread (UI-302, UI-367): read from and written to {@link VIEW_CHOICES}, or its modus's
 * own choices (UI-1882). Every way of
 * switching view (mode-line tabs, `:view`, `] v` / `[ v`, init files' `omfp.run("view.switch")`) goes through
 * {@link chooseView}.
 */

import { INDEX_TOPIC } from "@omfp/protocol";
import { useEffect, useLayoutEffect } from "react";
import { MAIN_SLOT } from "../view/layout.ts";
import { keepListedTabs } from "../vm/tab-choices.ts";
import { activeView, chooseView as choose, keepListed } from "../vm/view-choices.ts";
import { useCurrentWorkspaceId } from "./actions.ts";
import { useWindowState } from "./hooks.ts";
import { type OmfpHost, useHost } from "./host.tsx";
import { PENDING_TAB, SELECTED_THREAD, SHOWN_VIEW, TAB_CHOICES, type VIEW_CHOICES, WORKSPACE_APP } from "./keys.ts";
import { currentViewChoices, MODUS, viewChoicesKey } from "./modus.ts";
import { selectTab } from "./tab-choices.ts";

/** The id among `viewIds` (the current workspace's views) this window shows for the selected thread (else the draft
 * thread): the thread's view, else `undefined` (the workspace's default view). */
export function useActiveView(viewIds: readonly string[]): string | undefined {
  const [modus] = useWindowState(MODUS);
  const [choices] = useWindowState(viewChoicesKey(modus));
  const [selected] = useWindowState(SELECTED_THREAD);
  const [app] = useWindowState(WORKSPACE_APP);
  if (app !== undefined) return viewIds.includes(app.viewId) ? app.viewId : undefined;
  return activeView(choices, selected, viewIds);
}

/** Switches this window to `viewId`: the selected thread's view (none: the draft thread's). */
export function chooseView(host: OmfpHost, viewId: string): void {
  if (host.window.get(WORKSPACE_APP) !== undefined) return;
  const selected = host.window.get(SELECTED_THREAD);
  host.window.set(currentViewChoices(host), (choices) => choose(choices, selected, viewId));
}

/**
 * Keeps {@link VIEW_CHOICES} up to date, for the frame: the threads the live index no longer lists (deleted) are
 * dropped, with their tabs and those of the workspaces it no longer lists from {@link TAB_CHOICES} (UI-372).
 */
export function useViewChoicesUpkeep(): void {
  const host = useHost();
  useEffect(() => {
    const prune = () => {
      const snapshot = host.frames.getSnapshot();
      if (snapshot.topics.find((state) => state.topic === INDEX_TOPIC)?.sync.kind !== "live") {
        return;
      }
      const { threads, workspaces } = snapshot.index;
      // A thread just created is selected, with its draft's view and tabs, before the index may list it.
      const selectedThread = host.window.get(SELECTED_THREAD);
      const kept = { has: (id: string) => id === selectedThread || threads.has(id) };
      host.window.set(currentViewChoices(host), (choices) => keepListed(choices, kept));
      host.window.set(TAB_CHOICES, (choices) => keepListedTabs(choices, kept, workspaces));
    };
    prune();
    return host.frames.subscribe(() => {
      if (host.frames.getSnapshot().dirty.index) {
        prune();
      }
    });
  }, [host]);
}

const NO_WIDGETS: readonly string[] = [];

/**
 * Publishes the view the frame renders, with the thread and workspace it renders it for and the widgets of its layout
 * (`widgets`, the same array while the layout is), as {@link SHOWN_VIEW} (UI-372, UI-1132), before the passive effects
 * of its widgets run; then, once `ready` (the workspace's views arrived, so the view is not the built-in one standing
 * in while they load), selects the {@link PENDING_TAB} opened for that thread (a draft thread: of that workspace) in
 * it.
 */
export function useShownView(
  viewId: string | undefined,
  ready: boolean,
  widgets: readonly string[] = NO_WIDGETS,
): void {
  const host = useHost();
  const [threadId] = useWindowState(SELECTED_THREAD);
  const workspaceId = useCurrentWorkspaceId();
  const [pending] = useWindowState(PENDING_TAB);
  useLayoutEffect(
    () =>
      host.window.set(SHOWN_VIEW, viewId === undefined ? undefined : { threadId, workspaceId, viewId, ready, widgets }),
    [host, threadId, workspaceId, viewId, ready, widgets],
  );
  useLayoutEffect(() => {
    if (
      ready &&
      pending !== undefined &&
      viewId !== undefined &&
      pending.threadId === threadId &&
      pending.workspaceId === workspaceId
    ) {
      host.window.set(PENDING_TAB, undefined);
      selectTab(host, viewId, MAIN_SLOT, pending.tabId);
    }
  }, [host, ready, pending, threadId, workspaceId, viewId]);
}
