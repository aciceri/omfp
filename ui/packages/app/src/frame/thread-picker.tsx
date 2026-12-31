/** Space / previews threads without discarding a draft; only confirmation commits the selection. */
import { useCallback } from "react";
import { queueDepth, SELECTED_THREAD, useHost, useThreadActions, useThreads, useWorkspaces } from "../sdk/index.ts";
import { strings } from "../strings/index.ts";
import { displayTitle, isArchived } from "../vm/threads.ts";
import { Picker, usePickerSession } from "./picker.tsx";

export function ThreadPicker() {
  const host = useHost();
  const actions = useThreadActions();
  const threads = useThreads();
  const workspaces = useWorkspaces();
  const [session, close] = usePickerSession(
    { id: "threads.pick", title: strings.shell.commands.pickThread, aliases: ["threads"] },
    () => ({ original: host.window.get(SELECTED_THREAD) }),
  );
  const preview = useCallback((id: string) => host.window.set(SELECTED_THREAD, id), [host]);
  if (session === undefined) return null;
  return (
    <Picker
      id="thread-picker"
      title={strings.shell.commands.pickThread}
      empty={strings.shell.threads.noMatch}
      options={[...threads.values()]
        .filter((thread) => !isArchived(thread))
        .sort(
          (a, b) => b.updatedAt - a.updatedAt || a.position - b.position || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
        )
        .map((thread) => {
          const workspace = workspaces.get(thread.workspaceId)?.name ?? "";
          const queue = thread.queue;
          const queueTag =
            queue === undefined ? "" : strings.shell.threads.queueBadge(queueDepth(queue), queue.lagging);
          return {
            id: thread.id,
            title: displayTitle(thread),
            description: queueTag === "" ? workspace : workspace === "" ? queueTag : `${workspace} · ${queueTag}`,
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
