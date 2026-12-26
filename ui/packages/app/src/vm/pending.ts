/**
 * Messages sent from this window and not yet in the thread's own state (UI-1979). The protocol gives a transcript
 * message no id to match with its receipt, and the receipt and the message can arrive in either order. So a message
 * has landed once a user message or queue chip with its text came after it was sent, each counted for one send only.
 * An accepted one also yields to any newer message: a prompt template or an extension may have rewritten its text.
 * One whose reply was lost is back in the draft, not shown here, and still watched for: once it lands it was sent after
 * all, and leaves the draft (UI-2094). Only its own text proves that.
 */

import type { ImageContent, ThreadState } from "@omfp/core";
import { isObject } from "../sdk/json.ts";

export interface PendingPrompt {
  readonly id: string;
  readonly text: string;
  readonly images: readonly ImageContent[];
  /** Sent as steering or a follow-up: the thread's queue shows it once accepted. */
  readonly queued: boolean;
  /** `lost`: its reply never came, so its text is in the draft while the message may still land. */
  readonly phase: "sending" | "accepted" | "lost";
  /** The thread when it was sent: the length of its transcript, and the chips that already had this text. */
  readonly before: { readonly transcript: number; readonly queued: number };
}

export function pendingPrompt(
  state: Pick<ThreadState, "transcript" | "queue">,
  message: Pick<PendingPrompt, "id" | "text" | "images" | "queued">,
): PendingPrompt {
  const before = { transcript: state.transcript.length, queued: chipsOf(state, message.text) };
  return { ...message, phase: "sending", before };
}

/** The list after the reply to `id`. A refused message is back in the draft, and a command handled without a turn never
 * becomes a message. */
export function settlePending(
  pending: readonly PendingPrompt[],
  id: string,
  result: "accepted" | "handled" | "refused" | "unknown",
): readonly PendingPrompt[] {
  if (result === "refused" || result === "handled") return pending.filter((entry) => entry.id !== id);
  const phase = result === "accepted" ? "accepted" : "lost";
  return pending.map((entry) => (entry.id === id ? { ...entry, phase } : entry));
}

/** The ids of the messages the thread has by their own text, whatever became of their replies. */
export function landedIds(
  state: Pick<ThreadState, "transcript" | "queue">,
  pending: readonly PendingPrompt[],
): ReadonlySet<string> {
  const { open } = matchOwn(state, pending);
  return new Set(pending.filter((entry) => !open.includes(entry)).map(({ id }) => id));
}

/** The messages to show below the transcript, in the order they were sent. */
export function unlanded(
  state: Pick<ThreadState, "transcript" | "queue" | "streaming">,
  pending: readonly PendingPrompt[],
): readonly PendingPrompt[] {
  // Exact matches first, so a rewritten message never takes the place of another one's own text.
  const { open, claimed } = matchOwn(state, pending);
  return open.filter((entry) => {
    if (entry.phase === "lost") return false;
    if (entry.phase === "sending") return true;
    // A reload or compaction can shorten the transcript. It already holds what was accepted.
    if (entry.queued || state.streaming !== null || state.transcript.length < entry.before.transcript) return false;
    const newer = state.transcript.findIndex((_, index) => index >= entry.before.transcript && !claimed.has(index));
    if (newer >= 0) claimed.add(newer);
    return newer < 0;
  });
}

/** Gives each message the first user message or chip with its text that came after it, each to one message only: the
 * messages still without one, and the transcript entries taken. */
function matchOwn(state: Pick<ThreadState, "transcript" | "queue">, pending: readonly PendingPrompt[]) {
  const claimed = new Set<number>();
  const chips = new Map<string, number>();
  const open = pending.filter(({ before, text }) => {
    const own = state.transcript.findIndex(
      ({ message }, index) =>
        index >= before.transcript &&
        !claimed.has(index) &&
        message.role === "user" &&
        contentText(message.content) === text,
    );
    if (own >= 0) {
      claimed.add(own);
      return false;
    }
    const taken = Math.max(chips.get(text) ?? 0, before.queued);
    if (chipsOf(state, text) <= taken) return true;
    chips.set(text, taken + 1);
    return false;
  });
  return { open, claimed };
}

function chipsOf({ queue }: Pick<ThreadState, "queue">, text: string): number {
  return [...queue.steering, ...queue.follow_up].filter((chip) => chip.trim() === text).length;
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((part) => (isObject(part) && part.type === "text" && typeof part.text === "string" ? [part.text] : []))
    .join("\n")
    .trim();
}
