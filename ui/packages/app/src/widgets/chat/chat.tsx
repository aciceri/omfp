/**
 * `omfp:chat`: the conversation of the selected thread — the transcript with the messages on their way
 * (UI-1979), the notice of a turn a daemon restart interrupted (UI-932) and the pending interactions inline at its bottom (UI-070), then the queue chips and the
 * composer; with no thread selected, the draft thread (UI-023, UI-1968).
 * `omfp:thinking` is the same conversation with all of the agent's work in it, to read beside the chat (UI-2133).
 */

import { DRAFT_CREATING, DRAFT_MESSAGE, DRAFT_READS, DRAFT_THREAD, isBlank, strings, useWindowState } from "omfp/sdk";
import { ComposerWidget } from "./composer.tsx";
import { Interactions } from "./interactions.tsx";
import { InterruptedTurn } from "./interrupted.tsx";
import { PendingMessages } from "./pending.tsx";
import type { WidgetProps } from "./props.ts";
import { useChatDetail, useSelectedThread } from "./state.ts";
import { ThreadPlaceholder, Transcript } from "./transcript.tsx";

/** Only an empty draft needs instructions. A pending or restored message already has its own feedback. */
function DraftHint() {
  const [message] = useWindowState(DRAFT_MESSAGE);
  const [creating] = useWindowState(DRAFT_CREATING);
  const [reads] = useWindowState(DRAFT_READS);
  return !creating && reads.length === 0 && isBlank(message) ? strings.shell.draft.empty : null;
}

export function ChatWidget(_props: WidgetProps) {
  const { threadId, view } = useSelectedThread();
  const detail = useChatDetail();
  const [draft] = useWindowState(DRAFT_THREAD);
  if (threadId === undefined && draft !== undefined) {
    return (
      <section className="omfp-chat" data-testid="draft-thread-view" data-workspace-id={draft.workspaceId}>
        <div className="omfp-chat__empty" data-testid="draft-empty">
          <DraftHint />
        </div>
        <ComposerWidget />
      </section>
    );
  }
  if (threadId === undefined || view === undefined) {
    return <ThreadPlaceholder threadId={threadId} />;
  }
  return (
    <section className="omfp-chat" data-testid="thread" data-thread-id={threadId}>
      <Transcript
        key={threadId}
        threadId={threadId}
        state={view.state}
        detail={detail}
        footer={
          <>
            <PendingMessages threadId={threadId} state={view.state} />
            <InterruptedTurn threadId={threadId} />
            <Interactions threadId={threadId} view={view} />
          </>
        }
      />
      <ComposerWidget />
    </section>
  );
}

/** Always whole, whatever the chat shows. A question waiting for the user can be answered here too, as the chat's tab may
 * be hidden behind this one. */
export function ThinkingWidget(_props: WidgetProps) {
  const { threadId, view } = useSelectedThread();
  if (threadId === undefined || view === undefined) {
    return <ThreadPlaceholder threadId={threadId} />;
  }
  return (
    <section className="omfp-chat" data-testid="thinking-view" data-thread-id={threadId}>
      <Transcript
        key={threadId}
        threadId={threadId}
        place={`${threadId}/thinking`}
        state={view.state}
        detail="full"
        footer={<Interactions threadId={threadId} view={view} />}
      />
    </section>
  );
}
