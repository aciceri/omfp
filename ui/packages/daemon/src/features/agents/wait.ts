/**
 * `omfp_thread_wait` (AGT-043, AGT-044): waits until another thread is done instead of polling it. A thread is done
 * once it settled with no prompt in flight: a prompt the thread accepted (its `updatedAt` moved) after its last
 * `agent_settled` is still on its way, so a wait right after `thread.prompt` answered does not end on the previous
 * turn. The kernel does not tell one prompt's end from the next one's: `promptId` is accepted and the wait ends when
 * the thread settles. It ends early when the thread needs the user (a pending dialog), failed or stopped, and after
 * its timeout.
 */

import type { AgentMessage, ThreadState } from "@omfp/core";
import type { KernelContext } from "../../kernel/context.ts";
import { Params } from "../../kernel/errors.ts";
import type { ThreadRuntime } from "../../kernel/threads.ts";
import { RpcFailure } from "../../rpc.ts";
import type { ThreadWaitAnswer } from "./contract.ts";

/** How long a wait lasts without `timeoutSeconds`. */
export const DEFAULT_TIMEOUT_SECONDS = 600;
/** The longest `timeoutSeconds`. */
export const MAX_TIMEOUT_SECONDS = 3600;

/** When each thread last settled (`agent_settled`), since the daemon started. */
export class SettledTimes {
  readonly #at = new Map<string, number>();
  /** Threads that settled before the daemon started count as settled at its start. */
  readonly #start = Date.now();

  constructor(k: KernelContext) {
    k.threads.onEvent((thread, event) => {
      if (event.kind === "pi" && event.event.type === "agent_settled") this.#at.set(thread.id, Date.now());
    });
  }

  /** Whether a prompt `thread` accepted is still on its way to settling. */
  inFlight(thread: ThreadRuntime): boolean {
    return thread.row.updatedAt > (this.#at.get(thread.id) ?? this.#start);
  }
}

/** Runs one wait of thread `caller`'s agent. */
export async function threadWait(
  k: KernelContext,
  settled: SettledTimes,
  caller: string,
  raw: unknown,
): Promise<ThreadWaitAnswer> {
  const params = new Params("omfp_thread_wait", raw);
  const threadId = params.string("threadId").trim();
  if (threadId === "") throw params.invalid("`threadId` must be a non-empty string");
  const promptId = params.raw("promptId");
  if (promptId !== undefined && promptId !== null && (typeof promptId !== "string" || promptId.trim() === "")) {
    throw params.invalid("`promptId` must be a non-empty string");
  }
  const seconds = params.raw("timeoutSeconds") ?? DEFAULT_TIMEOUT_SECONDS;
  if (!Number.isInteger(seconds) || (seconds as number) < 1 || (seconds as number) > MAX_TIMEOUT_SECONDS) {
    throw params.invalid(`\`timeoutSeconds\` must be an integer from 1 to ${MAX_TIMEOUT_SECONDS}`);
  }
  if (threadId === caller) {
    throw new RpcFailure(
      "bad_request",
      "a thread cannot wait for itself: its session never settles while this tool runs",
    );
  }
  const thread = k.threads.require(threadId);
  await thread.hydrate();
  const answer = (status: ThreadWaitAnswer["status"]): ThreadWaitAnswer => ({
    threadId,
    status,
    lastAssistantText: lastAssistantText(thread.state),
  });
  const now = status(thread, settled);
  if (now !== undefined) return answer(now);
  const { promise, resolve } = Promise.withResolvers<ThreadWaitAnswer>();
  const stop = k.threads.onEvent((changed) => {
    if (changed.id !== threadId) return;
    const reached = status(thread, settled);
    if (reached !== undefined) resolve(answer(reached));
  });
  const timer = setTimeout(() => resolve(answer("timeout")), (seconds as number) * 1000);
  try {
    return await promise;
  } finally {
    stop();
    clearTimeout(timer);
  }
}

/** Whether the wait is over, and why; `undefined` while the thread works on. */
function status(thread: ThreadRuntime, settled: SettledTimes): ThreadWaitAnswer["status"] | undefined {
  const state = thread.state;
  if (state.interactions.length > 0) return "needs_attention";
  if (state.process.state === "failed") return "failed";
  if (state.settled && !settled.inFlight(thread)) return "done";
  if (state.process.state === "stopped" && !settled.inFlight(thread)) return "stopped";
  return undefined;
}

/** The text blocks of the transcript's last assistant message, `""` without one. */
export function lastAssistantText(state: ThreadState): string {
  const message: AgentMessage | undefined = state.transcript.findLast(
    (entry) => entry.message.role === "assistant",
  )?.message;
  if (message === undefined || !Array.isArray(message.content)) return "";
  return message.content
    .flatMap((block) => (block.type === "text" ? [block.text.trim()] : []))
    .filter((text) => text !== "")
    .join("\n");
}
