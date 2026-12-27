/** The messages this window sent, shown below the transcript until the thread itself shows them (UI-1979). One restored
 * to the draft because its reply was lost leaves it when the thread turns out to have it (UI-2094). */

import type { ThreadState } from "@omfp/core";
import {
  landedIds,
  type OmfpHost,
  type PendingPrompt,
  pendingPrompt,
  sentMessageView,
  settlePending,
  unlanded,
  useHost,
  useWindowState,
  windowKey,
} from "omfp/sdk";
import { memo, useEffect, useMemo } from "react";
import { MessageRow } from "./message.tsx";
import { withdrawArrived } from "./sending.tsx";

type Reply = Parameters<typeof settlePending>[2];
const NONE: readonly PendingPrompt[] = [];
const pendingKey = (threadId: string) => windowKey<readonly PendingPrompt[]>(`chat/pending/${threadId}`, NONE);

/** Shows a message at once; the returned function takes the reply to it and answers what it means: a lost reply to a
 * message the thread already has is an acceptance (UI-2094). The composer does not render on thread events, so this
 * reads the thread as it is now. */
export function trackPending(
  { window, client }: OmfpHost,
  threadId: string,
  message: Pick<PendingPrompt, "id" | "text" | "images" | "queued">,
) {
  const state = client.model.thread(threadId)?.state;
  if (state === undefined) return undefined;
  const key = pendingKey(threadId);
  const { id } = message;
  // This send took the whole draft, a restored message included: from now on that one arrives as part of this one.
  const waiting = window.get(key).filter(({ phase }) => phase !== "lost");
  window.set(key, [...waiting, pendingPrompt(state, message)]);
  return (reply: Reply): Reply => {
    const pending = window.get(key);
    const now = client.model.thread(threadId)?.state;
    const result = reply === "unknown" && now && landedIds(now, pending).has(id) ? "accepted" : reply;
    window.set(key, settlePending(pending, id, result));
    return result;
  };
}

export function PendingMessages({ threadId, state }: { threadId: string; state: ThreadState }) {
  const key = useMemo(() => pendingKey(threadId), [threadId]);
  const [pending, setPending] = useWindowState(key);
  const shown = unlanded(state, pending);
  // Landed messages stay listed while others wait, so one transcript message never stands for two equal sends.
  const { window } = useHost();
  useEffect(() => {
    const landed = landedIds(state, pending);
    const arrived = pending.filter(({ id, phase }) => phase === "lost" && landed.has(id)).map(({ id }) => id);
    if (arrived.length === 0) return;
    withdrawArrived(window, threadId, arrived);
    setPending((current) => arrived.reduce((list, id) => settlePending(list, id, "accepted"), current));
  }, [state, pending, window, threadId, setPending]);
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
