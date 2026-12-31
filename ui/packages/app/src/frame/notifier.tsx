/**
 * Routes this window's notices (UI-096, UI-192, UI-194) as the daemon's `[ui] notifications` says (UI-097): with
 * `background` (default) a system notification while the window does not have focus, a mode-line notice while it
 * has; `always` adds the system notification while it has focus too; `never` shows neither. A notice about the
 * thread the user is on is dropped while the window has focus, unless its agent asked for it (`onThread`, UI-215);
 * visiting a thread clears its notices. Thread changes become notices here (`notifications.ts`), the notifications the
 * daemon sends the window (agents', widgets', init files') in `agent-notices.tsx`. A click on a system notification —
 * the window's own, or one the service worker says was pressed for this window (a push, UI-1020) — focuses the window
 * and selects its thread (opens the normal app on it from a standalone app, UI-1705), else goes to its `url` (UI-1019).
 */

import type { ThreadSummary } from "@omfp/protocol";
import { type ReactNode, useCallback, useEffect, useRef } from "react";
import { currentWorkspaceId, useVisibleThreadId, visibleThreadId } from "../sdk/actions.ts";
import {
  DEFAULT_NOTIFICATIONS,
  useAnnounce,
  useHost,
  useSettings,
  useThreadActions,
  useThreads,
} from "../sdk/index.ts";
import { WORKSPACE_APP } from "../sdk/keys.ts";
import { threadLaunchPath } from "../sdk/thread-link.tsx";
import { strings } from "../strings/index.ts";
import { type NotificationPort, threadNotices } from "./notifications.ts";

export interface NotifierProps {
  readonly port: NotificationPort | undefined;
  /** `document.hasFocus()` in the browser. */
  readonly hasFocus: () => boolean;
  /** Brings the window to the front (`window.focus()`). */
  readonly focusWindow: () => void;
}

export function Notifier({ port, hasFocus, focusWindow }: NotifierProps): ReactNode {
  const host = useHost();
  const { notices, window } = host;
  const threads = useThreads();
  const actions = useThreadActions();
  const announce = useAnnounce();
  const mode = useSettings().ui.notifications ?? DEFAULT_NOTIFICATIONS;
  const selected = useVisibleThreadId();
  const previous = useRef<ReadonlyMap<string, ThreadSummary> | undefined>(undefined);
  useAskPermission(mode === "never" ? undefined : port);
  const open = useCallback(
    (target: { readonly threadId?: string | undefined; readonly url?: string | undefined }) => {
      focusWindow();
      if (target.threadId !== undefined) {
        if (window.get(WORKSPACE_APP) === undefined) {
          actions.select(target.threadId);
        } else {
          notices.go(threadLaunchPath(target.threadId));
        }
      } else if (target.url !== undefined) {
        notices.go(target.url);
      }
    },
    [focusWindow, actions, notices, window],
  );
  useEffect(
    () =>
      notices.route((notice) => {
        if (
          host.peer &&
          notice.threadId !== undefined &&
          host.frames.getSnapshot().index.threads.get(notice.threadId)?.workspaceId !== currentWorkspaceId(host)
        )
          return;
        if (mode === "never") {
          return;
        }
        const focused = hasFocus();
        if (
          focused &&
          notice.onThread !== true &&
          notice.threadId !== undefined &&
          notice.threadId === visibleThreadId(host)
        ) {
          return;
        }
        const system =
          port !== undefined && port.permission() === "granted" && (mode === "always" || !focused) ? port : undefined;
        system?.show(notice, () => open(notice));
        // Without focus the mode line keeps it only when no system notification could be shown; the window's
        // messages keep it either way (UI-521).
        if (focused || system === undefined) {
          notices.show(notice);
          // The live region already speaks the threads awaiting input (UI-092).
          if (notice.tone !== "attention") {
            announce(strings.shell.notices.announce(notice.title, notice.body));
          }
        } else {
          notices.remember(notice.tone, notice.body, notice.title);
        }
      }),
    [notices, host, port, mode, hasFocus, open, announce],
  );
  useEffect(() => port?.onWorkerClick?.(open), [port, open]);
  useEffect(() => {
    const before = previous.current;
    previous.current = threads;
    if (before === undefined) {
      return;
    }
    for (const { tone, ...request } of threadNotices(before, threads)) {
      notices.notify(request, tone);
    }
  }, [threads, notices]);
  useEffect(() => {
    if (selected !== undefined) {
      notices.clearThread(selected);
    }
  }, [selected, notices]);
  return null;
}

/** Browsers only grant the permission from a user gesture: ask on the first key press or pointer press. */
function useAskPermission(port: NotificationPort | undefined): void {
  useEffect(() => {
    if (port === undefined || port.permission() !== "default") {
      return;
    }
    const ask = () => {
      stop();
      void port.requestPermission();
    };
    const stop = () => {
      document.removeEventListener("pointerdown", ask, true);
      document.removeEventListener("keydown", ask, true);
    };
    document.addEventListener("pointerdown", ask, true);
    document.addEventListener("keydown", ask, true);
    return stop;
  }, [port]);
}
