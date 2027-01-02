/**
 * Window-local opened file tabs, floating panels, and the missing-file picker (AGT-027, UI-115, UI-117).
 * File data hooks and the poll timer are implemented separately and re-exported here.
 */

import type { VimMode } from "@omfp/kit";
import type { FileCandidate } from "@omfp/protocol";
import { useContext, useEffect, useMemo, useState } from "react";
import { strings } from "../strings/index.ts";
import { MAIN_SLOT } from "../view/layout.ts";
import {
  closeOpenedTab,
  decodeFloatingPanel,
  decodeOpenFiles,
  type FileTabs,
  FLOATING_PANEL_DEFAULT,
  type FloatingPanel,
  fileTabId,
  NO_FILE_TABS,
  neighbourTab,
  normalizeTabs,
  type OpenFileOptions,
  type OpenFiles,
  openTab,
  retargetTab,
  workspaceTabId,
  workspaceTabPath,
} from "../vm/files.ts";
import { replaceTab } from "../vm/tab-choices.ts";
import { currentWorkspaceId, reportError } from "./actions.ts";
import { useSnapshot, useWindowState } from "./hooks.ts";
import { type OmfpHost, useHost } from "./host.tsx";
import { PENDING_TAB, SELECTED_THREAD, SHOWN_VIEW, TAB_CHOICES } from "./keys.ts";
import { chosenTabOf, selectTab, showMainSlot, useChosenTab } from "./tab-choices.ts";
import { WidgetScope } from "./widget.ts";
import { type WindowKey, windowKey } from "./window-store.ts";

export {
  errorCode,
  type FileLoadStatus,
  type FileState,
  type FoundFiles,
  fileUrl,
  type SaveResult,
  useFile,
  useFileUrl,
  useFileViewer,
  useFindFile,
} from "./file-data.ts";
export { FILE_POLL_MS, type FilePoll, intervalPoll } from "./file-poll.ts";

/**
 * The open file tabs of every workspace in this window, with the widget tabs reveals opened in the `main` slot, kept
 * in `localStorage` (UI-115, UI-373).
 */
export const OPEN_FILES = windowKey<OpenFiles>("openFiles", {}, decodeOpenFiles);

/** Where the floating file panel sits and whether it is minimised, kept in `localStorage` (UI-115). */
export const FLOATING_FILES = windowKey<FloatingPanel>("floatingFiles", FLOATING_PANEL_DEFAULT, decodeFloatingPanel);

/** Where a floating widget panel (UI-230) of a workspace sits and whether it is minimised, kept in `localStorage`. */
export function floatingWidgetKey(workspaceId: string, panelId: string): WindowKey<FloatingPanel> {
  const name = `floatingWidget/${workspaceId}/${panelId}`;
  let key = FLOATING_WIDGET_KEYS.get(name);
  if (key === undefined) {
    key = windowKey<FloatingPanel>(name, FLOATING_PANEL_DEFAULT, decodeFloatingPanel);
    FLOATING_WIDGET_KEYS.set(name, key);
  }
  return key;
}

/** One key object per panel, so hooks see a stable key. */
const FLOATING_WIDGET_KEYS = new Map<string, WindowKey<FloatingPanel>>();

/** A path that does not exist, with the files it may name, for the frame's file picker (UI-117). */
export interface FilePicker {
  readonly workspaceId: string;
  /** The path as it was opened. */
  readonly path: string;
  readonly options: OpenFileOptions;
  readonly candidates: readonly FileCandidate[];
}

/** The file picker the frame shows; `undefined` when none is open (UI-117). */
export const FILE_PICKER = windowKey<FilePicker | undefined>("filePicker", undefined);

/** vim's mode while a file editor has the focus, for the mode line (UI-112); `undefined` otherwise. */
export const EDITOR_MODE = windowKey<VimMode | undefined>("editorMode", undefined);

/** Opens `path` in this window's current workspace, or in `options.workspaceId`'s (UI-115); without a workspace it
 * reports why. A path inside the workspace folder opens as its workspace-relative path, so every spelling of a file
 * gives one tab (UI-119). */
export function openFile(host: OmfpHost, path: string, options: OpenFileOptions = {}): void {
  const workspaceId = options.workspaceId ?? currentWorkspaceId(host);
  if (workspaceId === undefined) {
    reportError(host, new Error(strings.shell.files.noWorkspace(path)));
    return;
  }
  const folder = folderOf(host, workspaceId);
  const tabPath = workspaceTabPath(folder, path);
  host.window.set(OPEN_FILES, (files) => ({
    ...files,
    [workspaceId]: openTab(normalizeTabs(files[workspaceId] ?? NO_FILE_TABS, folder), tabPath, options),
  }));
  selectOpenedTab(host, workspaceId, fileTabId(tabPath));
}

/** The folder of `workspaceId` by the live index, which file tabs are relative to (UI-119); `undefined` until the
 * index has it. */
function folderOf(host: OmfpHost, workspaceId: string): string | undefined {
  return host.frames.getSnapshot().index.workspaces.get(workspaceId)?.path;
}

/** The view the frame renders for the selected thread (none: the draft thread of the current workspace); `undefined`
 * while it renders another thread or workspace (a switch not rendered yet) or none, and, with `ready`, while it is the
 * built-in view standing in until the workspace's views arrive. */
function shownViewId(host: OmfpHost, ready: boolean): string | undefined {
  const shown = host.window.get(SHOWN_VIEW);
  return shown !== undefined &&
    (shown.ready || !ready) &&
    shown.threadId === host.window.get(SELECTED_THREAD) &&
    shown.workspaceId === currentWorkspaceId(host)
    ? shown.viewId
    : undefined;
}

/**
 * Selects the opened tab `tabId` of `workspaceId`'s `main` slot (a file's or a revealed widget's, UI-115, UI-373) in
 * the view shown, for the selected thread only (else the draft thread, UI-372); right after a thread switch, or while
 * the workspace's views load, once the frame renders that thread's own view ({@link PENDING_TAB}). Another
 * workspace's tab selects nothing: no thread of it is shown.
 */
export function selectOpenedTab(host: OmfpHost, workspaceId: string, tabId: string): void {
  if (workspaceId !== currentWorkspaceId(host)) {
    return;
  }
  const viewId = shownViewId(host, true);
  if (viewId === undefined) {
    host.window.set(PENDING_TAB, { threadId: host.window.get(SELECTED_THREAD), workspaceId, tabId });
  } else {
    selectTab(host, viewId, MAIN_SLOT, tabId);
    showMainSlot(host);
  }
}

/**
 * Closes the opened tab `tabId` of `workspaceId` (a file's or a revealed widget's; a file by any spelling of its path,
 * UI-119): when the shown thread had it selected in `viewId` (the view, or floating panel, whose tab bar closed it; by
 * default the view shown), its neighbour is (UI-366), and the other threads of the workspace that had it selected go
 * back to their first tab (UI-372).
 */
export function closeOpened(
  host: OmfpHost,
  workspaceId: string,
  tabId: string,
  viewId: string | undefined = shownViewId(host, false),
): void {
  const stored = host.window.get(OPEN_FILES)[workspaceId];
  const folder = folderOf(host, workspaceId);
  const tabs = stored === undefined ? undefined : normalizeTabs(stored, folder);
  const id = workspaceTabId(folder, tabId);
  if (tabs === undefined || closeOpenedTab(tabs, id) === tabs) {
    return;
  }
  const shown = workspaceId === currentWorkspaceId(host) ? viewId : undefined;
  const chosen = shown === undefined ? undefined : chosenTabOf(host, shown, MAIN_SLOT);
  const selected = shown !== undefined && chosen !== undefined && workspaceTabId(folder, chosen) === id;
  host.window.set(OPEN_FILES, (files) => ({ ...files, [workspaceId]: closeOpenedTab(tabs, id) }));
  host.window.set(TAB_CHOICES, (choices) =>
    replaceTab(choices, workspaceId, threadsOf(host, workspaceId), id, undefined, (kept) =>
      workspaceTabId(folder, kept),
    ),
  );
  if (selected) {
    selectTab(host, shown, MAIN_SLOT, neighbourTab(tabs, id));
  }
}

/** Whether a thread is one of `workspaceId`'s, by the live index. */
function threadsOf(host: OmfpHost, workspaceId: string): (threadId: string) => boolean {
  const { threads } = host.frames.getSnapshot().index;
  return (threadId) => threads.get(threadId)?.workspaceId === workspaceId;
}

/** `openFile(path, { line?, diff? })` for this window (AGT-027); an absolute path outside the workspace folder opens
 * too, read-only (UI-700, UI-701). In a widget, a file of the widget's workspace (UI-2990): another one's tab shows once
 * a thread of that workspace does. */
export function useOpenFile(): (path: string, options?: OpenFileOptions) => void {
  const host = useHost();
  const workspaceId = useContext(WidgetScope)?.workspaceId;
  return useMemo(
    () => (path: string, options?: OpenFileOptions) =>
      openFile(host, path, workspaceId === undefined ? options : { workspaceId, ...options }),
    [host, workspaceId],
  );
}

/** What became of a path that does not exist (UI-117): `opened` its only candidate, `choosing` among several in the
 * frame's picker, `none` found. */
export type MissingOutcome = "opened" | "choosing" | "none";

/**
 * Looks for the file `path` names in the current workspace (`workspaces.find_file`, DMN-1472; the selected thread's tool
 * cards rank first): one candidate takes the place of `path`'s tab (or opens), several open the frame's picker.
 */
export async function findMissingFile(
  host: OmfpHost,
  path: string,
  options: OpenFileOptions = {},
): Promise<MissingOutcome> {
  const workspaceId = currentWorkspaceId(host);
  if (workspaceId === undefined) {
    return "none";
  }
  const threadId = host.window.get(SELECTED_THREAD);
  const found = await host.client.call("workspaces.find_file", {
    workspaceId,
    query: path,
    ...(threadId === undefined ? {} : { threadId }),
  });
  const [only] = found.candidates;
  if (only === undefined) {
    return "none";
  }
  if (found.candidates.length === 1) {
    chooseFile(host, workspaceId, path, only.path, options);
    return "opened";
  }
  host.window.set(FILE_PICKER, { workspaceId, path, options, candidates: found.candidates });
  return "choosing";
}

/**
 * Opens `chosen` in place of the tab of `path` (UI-117), closing the picker: the threads that selected `path`'s tab
 * select `chosen`'s (UI-372), whichever thread is shown when the lookup answers. Without a tab of `path`, `chosen`
 * opens as `openFile` opens it; both are compared as tabs keep them (UI-119).
 */
export function chooseFile(
  host: OmfpHost,
  workspaceId: string,
  path: string,
  chosen: string,
  options: OpenFileOptions = {},
): void {
  // A lookup answering alone may be another thread's; a choice in the picker is the user's, who wants to see it.
  const picked = host.window.get(FILE_PICKER) !== undefined;
  host.window.set(FILE_PICKER, undefined);
  const folder = folderOf(host, workspaceId);
  const from = workspaceTabPath(folder, path);
  const to = workspaceTabPath(folder, chosen);
  const tabs = normalizeTabs(host.window.get(OPEN_FILES)[workspaceId] ?? NO_FILE_TABS, folder);
  const tabbed = tabs.tabs.some((tab) => tab.path === from);
  host.window.set(OPEN_FILES, (files) => ({
    ...files,
    [workspaceId]: retargetTab(normalizeTabs(files[workspaceId] ?? NO_FILE_TABS, folder), from, to, options),
  }));
  if (tabbed) {
    host.window.set(TAB_CHOICES, (choices) =>
      replaceTab(choices, workspaceId, threadsOf(host, workspaceId), fileTabId(from), fileTabId(to), (kept) =>
        workspaceTabId(folder, kept),
      ),
    );
    const viewId = workspaceId === currentWorkspaceId(host) ? shownViewId(host, false) : undefined;
    if (picked && viewId !== undefined && chosenTabOf(host, viewId, MAIN_SLOT) === fileTabId(to)) {
      showMainSlot(host);
    }
  } else {
    selectOpenedTab(host, workspaceId, fileTabId(to));
  }
}

/** Closes the picker without a choice: the opening is cancelled, so the tab of the missing `path` closes (UI-117). */
export function cancelFilePicker(host: OmfpHost): void {
  const picker = host.window.get(FILE_PICKER);
  if (picker === undefined) {
    return;
  }
  host.window.set(FILE_PICKER, undefined);
  closeOpened(host, picker.workspaceId, fileTabId(picker.path));
}

/**
 * While `missing` (the file `path` does not exist as given), looks for the file it names once (UI-117): `undefined`
 * until it is missing, then `finding`, then the {@link MissingOutcome}.
 */
export function useMissingFile(
  path: string,
  missing: boolean,
  options: OpenFileOptions = {},
): "finding" | MissingOutcome | undefined {
  const host = useHost();
  const [outcome, setOutcome] = useState<{ readonly path: string; readonly found: MissingOutcome }>();
  const { line, diff } = options;
  useEffect(() => {
    if (!missing) {
      return;
    }
    let live = true;
    findMissingFile(host, path, { line, diff }).then(
      (found) => {
        if (live) {
          setOutcome({ path, found });
        }
      },
      (error: unknown) => {
        if (live) {
          setOutcome({ path, found: "none" });
          reportError(host, error);
        }
      },
    );
    return () => {
      live = false;
    };
  }, [host, path, missing, line, diff]);
  if (!missing) {
    return undefined;
  }
  return outcome?.path === path ? outcome.found : "finding";
}

/** A workspace's opened tabs in this window, with the one selected in the view shown and what changes them. */
export interface FileTabsState extends FileTabs {
  /** The tab the selected thread (else the draft thread) selected in the `main` slot (or the floating file panel) of
   * the view shown (UI-372); `undefined`: the slot's first tab. */
  readonly active: string | undefined;
  /** Selects a tab by id (a file's `fileTabId`, a widget's `widgetTabId`, a slot child's `layout:<instance>#<n>`) for
   * the selected thread in the view shown; `undefined`: the slot's first tab. */
  select(id: string | undefined): void;
  /** Closes the file `path`. */
  close(path: string): void;
  /** Closes an opened tab by id (a file's `fileTabId` or a widget's `widgetTabId`). */
  closeTab(id: string): void;
}

/** The folder of `workspaceId` by the live index, which its file tabs are relative to (UI-119); `undefined` until the
 * index has it. */
export function useWorkspaceFolder(workspaceId: string | undefined): string | undefined {
  return useSnapshot((snapshot) =>
    workspaceId === undefined ? undefined : snapshot.index.workspaces.get(workspaceId)?.path,
  );
}

/** `workspaceId`'s opened tabs, their paths as `openFile` keeps them (tabs kept before UI-119 included). */
export function useFileTabs(workspaceId: string | undefined): FileTabsState {
  const host = useHost();
  const [files] = useWindowState(OPEN_FILES);
  const [shown] = useWindowState(SHOWN_VIEW);
  const [chosen, select] = useChosenTab(shown?.viewId, MAIN_SLOT);
  const folder = useWorkspaceFolder(workspaceId);
  const stored = workspaceId === undefined ? NO_FILE_TABS : (files[workspaceId] ?? NO_FILE_TABS);
  const tabs = useMemo(() => normalizeTabs(stored, folder), [stored, folder]);
  // A selection kept with another spelling of a file's path (UI-119) selects that file's tab.
  const active = chosen === undefined ? undefined : workspaceTabId(folder, chosen);
  return useMemo(
    () => ({
      ...tabs,
      active,
      select: (id) => {
        select(id);
        showMainSlot(host);
      },
      close: (path) => {
        if (workspaceId !== undefined) {
          closeOpened(host, workspaceId, fileTabId(path));
        }
      },
      closeTab: (id) => {
        if (workspaceId !== undefined) {
          closeOpened(host, workspaceId, id);
        }
      },
    }),
    [host, tabs, active, select, workspaceId],
  );
}
