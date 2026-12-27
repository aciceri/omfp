/** `:backlog` / `:lagging` (UI-2117): ranks chats with queued messages, falling-behind chats first, with live preview. */
import { useCallback } from "react";
import {
  backlogThreads,
  formatQueueWait,
  queueDepth,
  SELECTED_THREAD,
  useClock,
  useHost,
  useThreadActions,
  useThreads,
  useWorkspaces,
} from "../sdk/index.ts";
import { strings } from "../strings/index.ts";
import { displayTitle } from "../vm/threads.ts";
import { Picker, usePickerSession } from "./picker.tsx";

export function BacklogPicker() {
  const host = useHost();
  const actions = useThreadActions();
  const threads = useThreads();
  const workspaces = useWorkspaces();
  const clock = useClock();
  const [session, close] = usePickerSession(
    {
      id: "threads.backlog",
      title: strings.shell.commands.backlog,
      description: strings.shell.commands.backlogDescription,
      aliases: ["backlog", "lagging"],
    },
    () => ({ original: host.window.get(SELECTED_THREAD) }),
  );
  const preview = useCallback((id: string) => host.window.set(SELECTED_THREAD, id), [host]);
  if (session === undefined) return null;
  const now = clock.now();
  return (
    <Picker
      id="backlog-picker"
      title={strings.shell.commands.backlog}
      empty={strings.shell.threads.backlogEmpty}
      options={backlogThreads([...threads.values()]).map((thread) => {
        const queue = thread.queue;
        const workspace = workspaces.get(thread.workspaceId)?.name ?? "";
        const depth = queue === undefined ? 0 : queueDepth(queue);
        const parts = [
          workspace,
          strings.chat.queue.count(depth),
          ...(queue?.lagging === true ? [strings.chat.queue.lagging] : []),
          ...(queue === undefined
            ? []
            : [
                strings.chat.queue.pace(queue.enqueued, queue.processed),
                strings.chat.queue.oldest(formatQueueWait(queue.oldestAt, now)),
              ]),
        ].filter((part) => part !== "");
        return {
          id: thread.id,
          title: displayTitle(thread),
          description: parts.join(" · "),
        };
      })}
      initial={session.original}
      preview={preview}
      choose={(id) => {
        actions.select(id);
        close();
      }}
      cancel={() => {
        host.window.set(SELECTED_THREAD, session.original);
        close();
      }}
    />
  );
}
