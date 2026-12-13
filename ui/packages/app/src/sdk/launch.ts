/**
 * Opens a window on what its address bar named (UI-214, UI-218; read by `takeLaunch`): the thread at once, the
 * workspace's draft thread once the live index lists the workspace, the view chosen with either, the prompt in the
 * draft's composer. An unknown workspace is reported in the window's errors. Until the frame shows the named thread's
 * or workspace's views, {@link LAUNCHING} keeps the window from showing the views standing in meanwhile (UI-223).
 * A view's app (`/app/<workspace>/<view>`, UI-1008; a full one, UI-1021) opens the same way and marks the window
 * {@link APP_VIEW}.
 */

import { INDEX_TOPIC } from "@omfp/protocol";
import { strings } from "../strings/index.ts";
import { type AppRoute, findWorkspace, type Launch } from "../vm/launch.ts";
import { reportError, threadActions } from "./actions.ts";
import { chooseView } from "./active-view.ts";
import type { OmfpHost } from "./host.tsx";
import { DRAFT_MESSAGE, DRAFT_THREAD, SELECTED_THREAD, WORKSPACE_APP } from "./keys.ts";
import { windowKey } from "./window-store.ts";

/** The window opens on a thread or a workspace whose views it does not show yet (UI-223): the frame hides its shell
 * and clears this once it shows them; a thread or workspace the daemon lacks clears it too. */
export const LAUNCHING = windowKey<boolean>("launching", false);

/** The view this window is the app of (UI-1008, UI-1009, UI-1021); none in an ordinary window. */
export const APP_VIEW = windowKey<AppRoute | undefined>("appView", undefined);

/** Opens the window as the app of `route`'s view: on its workspace's draft thread, showing the view (UI-1008, UI-1021). */
export function openApp(host: OmfpHost, route: AppRoute): void {
  host.window.set(APP_VIEW, route);
  if (route.standalone === true) {
    openWorkspaceApp(host, route);
  } else {
    applyLaunch(host, route);
  }
}

/** Resolves the workspace directly, never touching the conversational selection or its preferences (UI-1703). */
function openWorkspaceApp(host: OmfpHost, route: AppRoute): void {
  const { workspace, view: viewId } = route;
  const cached = host.launchCache?.workspace(workspace);
  host.window.set(WORKSPACE_APP, cached === undefined ? { viewId } : { viewId, workspaceId: cached });
  host.window.set(LAUNCHING, true);
  const settle = () => {
    const snapshot = host.frames.getSnapshot();
    if (snapshot.topics.find((state) => state.topic === INDEX_TOPIC)?.sync.kind !== "live") return false;
    const found = findWorkspace(snapshot.index.workspaces.values(), workspace)?.id;
    // Never redirect a cached app to another workspace when a name or folder was reused.
    if (found === undefined || (cached !== undefined && found !== cached)) {
      host.window.set(WORKSPACE_APP, { viewId });
      host.window.set(LAUNCHING, false);
    } else if (cached === undefined) {
      host.window.set(WORKSPACE_APP, { viewId, workspaceId: found });
    }
    return true;
  };
  if (!settle()) {
    const stop = host.frames.subscribe(() => {
      if (settle()) stop();
    });
  }
}

export function applyLaunch(host: OmfpHost, launch: Launch): void {
  const { thread, workspace, view, prompt } = launch;
  if (thread === undefined && workspace === undefined) {
    if (view !== undefined) {
      chooseView(host, view);
    }
    return;
  }
  host.window.set(LAUNCHING, true);
  if (workspace === undefined) {
    host.window.set(SELECTED_THREAD, thread);
    if (view !== undefined) {
      chooseView(host, view);
    }
  }
  const cached = workspace === undefined ? undefined : host.launchCache?.workspace(workspace);
  const open = (id: string) => {
    threadActions(host).openDraft(id);
    if (view !== undefined) {
      chooseView(host, view);
    }
    if (prompt !== undefined) {
      host.window.set(DRAFT_MESSAGE, (draft) => ({ ...draft, text: prompt }));
    }
  };
  if (cached !== undefined) open(cached);
  const startupDraft = host.window.get(DRAFT_MESSAGE);
  const settle = (): boolean => {
    const snapshot = host.frames.getSnapshot();
    if (snapshot.topics.find((state) => state.topic === INDEX_TOPIC)?.sync.kind !== "live") {
      return false;
    }
    if (workspace === undefined) {
      // A thread the index lacks has no workspace whose views could show.
      if (thread !== undefined && !snapshot.index.threads.has(thread)) {
        if (host.browserStartup && host.window.get(SELECTED_THREAD) === thread) {
          host.window.set(SELECTED_THREAD, undefined);
        }
        host.window.set(LAUNCHING, false);
      }
      return true;
    }
    const found = findWorkspace(snapshot.index.workspaces.values(), workspace);
    if (cached !== undefined) {
      const current = host.window.get(DRAFT_THREAD);
      // The window may have moved on while offline. Do not select, refocus or reseed a draft on reconciliation.
      if (current?.workspaceId !== cached || host.window.get(SELECTED_THREAD) !== undefined) return true;
      if (found?.id !== cached) {
        if (host.window.get(DRAFT_MESSAGE) !== startupDraft) {
          // A reused name or folder must never silently change where the user's offline text will go.
          reportError(host, strings.shell.launch.draftDestinationChanged(workspace));
          return true;
        }
        host.window.set(DRAFT_THREAD, found === undefined ? undefined : { ...current, workspaceId: found.id });
      }
    } else if (found !== undefined) {
      open(found.id);
    }
    if (found === undefined) {
      host.window.set(LAUNCHING, false);
      reportError(host, strings.shell.launch.unknownWorkspace(workspace));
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
