/**
 * Composer feedback (UI-1767, UI-1768). A prompt receipt only says the
 * daemon took the message. Agent activity has its own lifetime (UI-1274).
 */
import { StateMark } from "omfp/kit";
import { strings, useClock, useWindowState, windowKey } from "omfp/sdk";
import { useEffect, useMemo } from "react";

const text = strings.chat.composer;
const CONFIRM_MS = 2_000;

type Delivery =
  | { readonly kind: "sending"; readonly pending: number; readonly total: number; readonly failed: boolean }
  | { readonly kind: "sent"; readonly total: number; readonly until: number };

/** Count outstanding calls in this window, even while the thread's widget is unmounted.
 * A group with a lost or refused reply must never get an all-sent confirmation. */
export function useDelivery(threadId: string, blank: boolean) {
  const key = useMemo(() => windowKey<Delivery | undefined>(`chat/delivery/${threadId}`, undefined), [threadId]);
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
