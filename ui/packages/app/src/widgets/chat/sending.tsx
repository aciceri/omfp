/**
 * Composer feedback (UI-1967, UI-1968, UI-1973..1975, UI-2094). A prompt receipt only says the
 * daemon took the message. Agent activity has its own lifetime (UI-1274).
 */
import { StateMark } from "omfp/kit";
import {
  type Draft,
  draftKey,
  type OmfpHost,
  restoreFailedPrompts,
  restorePromptDraft,
  SELECTED_THREAD,
  strings,
  useClock,
  useHost,
  useWindowState,
  windowKey,
} from "omfp/sdk";
import { type RefObject, useEffect, useLayoutEffect, useMemo } from "react";

const text = strings.chat.composer;
const CONFIRM_MS = 2_000;

type Delivery =
  | { readonly kind: "sending"; readonly pending: number; readonly total: number; readonly failed: boolean }
  | { readonly kind: "sent"; readonly total: number; readonly until: number };

type Field = RefObject<HTMLTextAreaElement | null>;

const deliveryKey = (threadId: string) => windowKey<Delivery | undefined>(`chat/delivery/${threadId}`, undefined);

type Submission = { readonly id: string; readonly order: number; readonly draft: Draft; readonly unknown: boolean };
type Restoration = {
  readonly base: Draft;
  readonly failures: readonly Submission[];
  readonly shown: Draft;
};
type Attempts = { readonly last: number; readonly pending: number; readonly restored: Restoration | undefined };

function restore(current: Draft, prior: Restoration | undefined, failure: Submission): Restoration {
  // An edit, clear or resubmit makes the entire visible draft the user's again.
  const intact = prior?.shown === current ? prior : undefined;
  const base = intact?.base ?? current;
  const failures = [...(intact?.failures ?? [])];
  const later = failures.findIndex((entry) => entry.order > failure.order);
  failures.splice(later < 0 ? failures.length : later, 0, failure);
  const shown = restoreFailedPrompts(
    base,
    failures.map((entry) => entry.draft),
  );
  return { base, failures, shown };
}

const attemptsKey = (threadId: string) => windowKey<Attempts | undefined>(`chat/attempts/${threadId}`, undefined);

/** Shell and chat sends have separate progress indicators but share one draft. Retain the
 * order of overlapping failures until the next send, even across widget remounts: a message
 * whose reply was lost can still arrive ({@link withdrawArrived}). */
export function trackPrompt(window: OmfpHost["window"], threadId: string, id: string, sent: Draft) {
  const key = attemptsKey(threadId);
  const previous = window.get(key);
  const order = (previous?.last ?? 0) + 1;
  window.set(key, { last: order, pending: (previous?.pending ?? 0) + 1, restored: undefined });
  return (result: "accepted" | "refused" | "unknown") => {
    const active = window.get(key);
    if (!active) return;
    const field = draftKey(threadId);
    const restored =
      result === "accepted"
        ? active.restored
        : restore(window.get(field), active.restored, { id, order, draft: sent, unknown: result === "unknown" });
    const pending = active.pending - 1;
    window.set(key, pending === 0 && restored === undefined ? undefined : { last: active.last, pending, restored });
    if (result !== "accepted" && restored) restorePromptDraft(window, field, restored.shown, result);
  };
}

/** The messages `ids` were sent after all: take them out of the restored draft, unless the user made it their own
 * since. The reminder stays only while another message in it may have been sent (UI-2094). */
export function withdrawArrived(window: OmfpHost["window"], threadId: string, ids: readonly string[]): void {
  const key = attemptsKey(threadId);
  const active = window.get(key);
  const prior = active?.restored;
  const field = draftKey(threadId);
  if (!active || !prior || window.get(field) !== prior.shown) return;
  const failures = prior.failures.filter(({ id }) => !ids.includes(id));
  if (failures.length === prior.failures.length) return;
  const shown = restoreFailedPrompts(
    prior.base,
    failures.map(({ draft }) => draft),
  );
  window.set(key, { ...active, restored: failures.length === 0 ? undefined : { base: prior.base, failures, shown } });
  // The change itself retires the reminder.
  window.set(field, shown);
  if (failures.some(({ unknown }) => unknown)) restorePromptDraft(window, field, shown, "unknown");
}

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

/** The index can expose this chat before the create reply. Keep any later delivery already in that chat.
 * `typing` says whether the draft's editor has the desktop focus now: the field that sent may have remounted. */
export function useFirstReceipt(typing: () => boolean) {
  const { window } = useHost();
  const clock = useClock();
  return (threadId: string) => {
    const key = deliveryKey(threadId);
    if (window.get(key) !== undefined) return;
    if (typing()) resumeWhenOpen(window, threadId);
    window.set(key, { kind: "sent", total: 1, until: clock.now() + CONFIRM_MS });
  };
}

/** Remember a move to another field even if that field closes before the transcript arrives (UI-1973). */
export function useLoadingDelivery(threadId: string) {
  const { window } = useHost();
  useLayoutEffect(() => {
    if (window.get(RESUME) !== threadId) return;
    const cancel = () => {
      if (window.get(RESUME) === threadId) window.reset(RESUME);
    };
    if (document.activeElement !== document.body) return cancel();
    document.addEventListener("focusin", cancel, { once: true });
    return () => document.removeEventListener("focusin", cancel);
  }, [window, threadId]);
  return useDelivery(threadId, true);
}

/** Consume the request when the real editor opens. A layout or focus change during loading takes priority. */
export function useResumeTyping(threadId: string, field: Field, canFocus: boolean) {
  const { window } = useHost();
  useEffect(() => {
    if (window.get(RESUME) !== threadId) return;
    window.reset(RESUME);
    if (canFocus && window.get(SELECTED_THREAD) === threadId && document.activeElement === document.body) {
      field.current?.focus();
    }
  }, [window, threadId, field, canFocus]);
}

/** Count outstanding calls in this window, even while the thread's widget is unmounted.
 * A group with a lost or refused reply must never get an all-sent confirmation. */
export function useDelivery(threadId: string, blank: boolean) {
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
  reminder,
}: {
  waiting: string | undefined;
  sent?: string | undefined;
  notice: string | undefined;
  reminder?: string | undefined;
}) {
  const label = waiting ?? (notice || reminder ? undefined : sent);
  return (
    <div role="status" aria-atomic="true" className="omfp-composer__status" data-testid="send-status">
      {label && (
        <>
          <StateMark state={waiting ? "running" : "done"} />
          {label}
        </>
      )}
      {notice && <span>{notice}</span>}
      {reminder && <span>{reminder}</span>}
    </div>
  );
}
