/**
 * Shows the notifications an agent sends the user with `agents.notify` (DMN-125, UI-215): the daemon names the
 * window the user last used on the thread (or the one that keeps it) by its connection number (PRT-065) in
 * the thread's `notify`; that window hands each request once to `host.notices.notify` as an `info` notice about the
 * thread, so it is a system notification while the window has no focus and a mode-line notice while it has, even on
 * that very thread (the agent asked); opening it (a click, `:notice`) selects the thread. With no window subscribing
 * the thread the daemon sends the user's most recently focused window a `notify` window request instead (DMN-375),
 * shown the same way (UI-936); so does every `notify.send` (widgets, init files, scripts, PRT-240), whose request may
 * name no thread and carry a `url` that opening it goes to, and a `tag` a newer notice replaces it by (UI-1019). A
 * notice about a thread the window does not show names the thread (UI-937).
 */

import { type ReactNode, useEffect, useRef } from "react";
import { visibleThreadId } from "../sdk/actions.ts";
import { type NoticeRequest, type OmfpHost, useHost, useSnapshot } from "../sdk/index.ts";
import { strings } from "../strings/index.ts";

/** Hands a notification to the window's notices, naming its thread when the window does not show it. */
function notifyAbout(host: OmfpHost, request: NoticeRequest): void {
  const { threadId, title } = request;
  const thread = threadId === undefined ? undefined : host.frames.getSnapshot().index.threads.get(threadId);
  const named =
    thread === undefined || visibleThreadId(host) === threadId
      ? title
      : strings.shell.notices.agentTitle(thread.title, title);
  host.notices.notify({ ...request, title: named }, "info", { onThread: true });
}

export function AgentNotices(): ReactNode {
  const host = useHost();
  const connection = useSnapshot((snapshot) =>
    snapshot.connection.kind === "connected" ? snapshot.connection.hello.connection : undefined,
  );
  const threads = useSnapshot((snapshot) => snapshot.threads);
  // A thread followed again, or its snapshot after a resync, carries the request it already showed.
  const shown = useRef(new Set<string>());
  useEffect(() => {
    for (const [threadId, { state }] of threads) {
      const request = state.notify;
      if (request === null || request.connection !== connection || shown.current.has(request.id)) {
        continue;
      }
      shown.current.add(request.id);
      notifyAbout(host, { threadId, title: request.title, body: request.body });
    }
  }, [host, connection, threads]);
  useEffect(
    () =>
      host.client.onWindowRequest(({ request }) => {
        if (request.kind !== "notify") {
          return;
        }
        const { threadId, title, body, url, tag } = request;
        notifyAbout(host, {
          title,
          body,
          ...(threadId == null ? {} : { threadId }),
          ...(url == null ? {} : { url }),
          ...(tag == null ? {} : { tag }),
        });
      }),
    [host],
  );
  return null;
}
