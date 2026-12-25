/**
 * Composer feedback (UI-1767, UI-1768, UI-1773). A prompt receipt only says the
 * daemon took the message. Agent activity has its own lifetime (UI-1274).
 */
import { StateMark } from "omfp/kit";
import { type OmfpHost, SELECTED_THREAD, strings, useClock, useHost, useWindowState, windowKey } from "omfp/sdk";
import { type RefObject, useEffect, useMemo } from "react";

const text = strings.chat.composer;
const CONFIRM_MS = 2_000;

type Delivery =
  | { readonly kind: "sending"; readonly pending: number; readonly total: number; readonly failed: boolean }
  | { readonly kind: "sent"; readonly total: number; readonly until: number };

type Field = RefObject<HTMLTextAreaElement | null>;

const deliveryKey = (threadId: string) => windowKey<Delivery | undefined>(`chat/delivery/${threadId}`, undefined);

// An accepted first message has one chance to continue typing. Navigation can happen before
// React mounts the loading view, and the transcript can take longer than the confirmation timer.
const RESUME = windowKey<string | undefined>("chat/resumeTyping", undefined);
function resumeWhenOpen(window: OmfpHost["window"], threadId: string): void {
  window.set(RESUME, threadId);
  const stop = window.subscribe(SELECTED_THREAD, () => {
    if (window.get(SELECTED_THREAD) !== threadId) window.reset(RESUME);
  });
  const done = window.subscribe(RESUME, () => {
    stop();
    done();
  });
}

/** The index can expose this chat before the create reply. Keep any later delivery already in that chat. */
export function useFirstReceipt(field: Field, desktop: boolean) {
  const { window } = useHost();
  const clock = useClock();
  return (threadId: string) => {
    const key = deliveryKey(threadId);
    if (window.get(key) !== undefined) return;
    if (desktop && field.current !== null && field.current === document.activeElement) resumeWhenOpen(window, threadId);
    window.set(key, { kind: "sent", total: 1, until: clock.now() + CONFIRM_MS });
  };
}

/** Count outstanding calls in this window, even while the thread's widget is unmounted.
 * A group with a lost or refused reply must never get an all-sent confirmation. */
export function useDelivery(threadId: string, blank: boolean, field?: Field) {
  const { window } = useHost();
  const key = useMemo(() => deliveryKey(threadId), [threadId]);
  const [delivery, set] = useWindowState(key);
  const clock = useClock();
  const begin = () => {
    set((state) =>
      state?.kind === "sending"
        ? { ...state, pending: state.pending + 1, total: state.total + 1 }
        : { kind: "sending", pending: 1, total: 1, failed: false },
    );
  };
  const finish = (accepted: boolean) => {
    set((state) => {
      if (state?.kind !== "sending") return state;
      const failed = state.failed || !accepted;
      if (state.pending > 1) return { ...state, pending: state.pending - 1, failed };
      return failed ? undefined : { kind: "sent", total: state.total, until: clock.now() + CONFIRM_MS };
    });
  };
  useEffect(() => {
    if (!field || window.get(RESUME) !== threadId) return;
    window.reset(RESUME);
    if (blank && window.get(SELECTED_THREAD) === threadId && document.activeElement === document.body) {
      field.current?.focus();
    }
  }, [window, threadId, field, blank]);
  useEffect(() => {
    if (delivery?.kind !== "sent") return;
    const dismiss = () => set((current) => (current === delivery ? undefined : current));
    const left = delivery.until - clock.now();
    if (!blank || left <= 0) {
      dismiss();
      return;
    }
    return clock.every(left, dismiss);
  }, [delivery, blank, clock, set]);
  return {
    begin,
    finish,
    pending: delivery?.kind === "sending" ? text.sending(delivery.pending) : undefined,
    sent: delivery?.kind === "sent" && blank && clock.now() < delivery.until ? text.sent(delivery.total) : undefined,
  };
}

/** Keep the live region mounted before its contents change. */
export function SendStatus({
  waiting,
  sent,
  notice,
}: {
  waiting: string | undefined;
  sent?: string | undefined;
  notice: string | undefined;
}) {
  const label = waiting ?? (notice ? undefined : sent);
  return (
    <div role="status" aria-atomic="true" className="omfp-composer__status" data-testid="send-status">
      {label && (
        <>
          <StateMark state={waiting ? "running" : "done"} />
          {label}
        </>
      )}
      {notice && <span>{notice}</span>}
    </div>
  );
}
