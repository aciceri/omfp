/** The messages this window sent, shown below the transcript until the thread itself shows them (UI-1979). */

import type { ThreadState } from "@omfp/core";
import {
  type OmfpHost,
  type PendingPrompt,
  pendingPrompt,
  sentMessageView,
  settlePending,
  unlanded,
  useWindowState,
  windowKey,
} from "omfp/sdk";
import { memo, useEffect, useMemo } from "react";
import { MessageRow } from "./message.tsx";

const NONE: readonly PendingPrompt[] = [];
const pendingKey = (threadId: string) => windowKey<readonly PendingPrompt[]>(`chat/pending/${threadId}`, NONE);

/** Shows a message at once; the returned function takes the reply to it. The composer does not render on thread events,
 * so this reads the thread as it is now. */
export function trackPending(
  { window, client }: OmfpHost,
  threadId: string,
  message: Pick<PendingPrompt, "text" | "images" | "queued">,
) {
  const state = client.model.thread(threadId)?.state;
  if (state === undefined) return undefined;
  const key = pendingKey(threadId);
  const id = crypto.randomUUID();
  window.set(key, [...window.get(key), pendingPrompt(state, { ...message, id })]);
  return (result: Parameters<typeof settlePending>[2]) => window.set(key, settlePending(window.get(key), id, result));
}

export function PendingMessages({ threadId, state }: { threadId: string; state: ThreadState }) {
  const key = useMemo(() => pendingKey(threadId), [threadId]);
  const [pending, setPending] = useWindowState(key);
  const shown = unlanded(state, pending);
  // Landed messages stay listed while others wait, so one transcript message never stands for two equal sends.
  const done = pending.length > 0 && shown.length === 0 && pending.every(({ phase }) => phase === "accepted");
  useEffect(() => {
    if (done) setPending((current) => (current === pending ? NONE : current));
  }, [done, pending, setPending]);
  // The composer's status announces the send, and the transcript the message itself.
  return shown.length === 0 ? null : (
    <div aria-live="off" data-testid="pending-messages">
      {shown.map((entry) => (
        <PendingMessage key={entry.id} threadId={threadId} entry={entry} />
      ))}
    </div>
  );
}

const PendingMessage = memo(function PendingMessage({ threadId, entry }: { threadId: string; entry: PendingPrompt }) {
  const { id, text, images, phase } = entry;
  const view = useMemo(() => sentMessageView(text, images), [text, images]);
  return (
    <div className="omfp-pending" data-testid="pending-message" data-phase={phase}>
      <MessageRow
        threadId={threadId}
        cardKey={`${threadId}/pending/${id}`}
        view={view}
        streaming={false}
        continues={false}
        sending={phase === "sending"}
      />
    </div>
  );
});
