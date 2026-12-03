/**
 * `omfp_thread_wait` (AGT-043, AGT-044, AGT-345): waits until another thread is done instead of polling it. A thread
 * is done once it settled with no prompt in flight: a prompt the thread accepted (its `updatedAt` moved) after its last
 * `agent_settled` is still on its way, so a wait right after `thread.prompt` answered does not end on the previous
 * turn. With a `promptId` that `thread.prompt` (or `threads.create`'s first message) answered, the wait ends once the
 * first `agent_settled` after that prompt was accepted closed its run, whatever came after it; a `promptId` this daemon
 * does not know waits as without one. It ends early when the thread needs the user (a pending dialog or a waiting
 * card, DMN-911), failed or stopped, and after its timeout.
 */

import type { AgentMessage, ThreadState } from "@omfp/core";
import type { KernelContext } from "../../kernel/context.ts";
import { Params } from "../../kernel/errors.ts";
import type { ThreadRuntime } from "../../kernel/threads.ts";
import { RpcFailure } from "../../rpc.ts";
import { onPromptAccepted } from "../threads.ts";
import type { ThreadWaitAnswer } from "./contract.ts";

/** How long a wait lasts without `timeoutSeconds`. */
export const DEFAULT_TIMEOUT_SECONDS = 600;
/** The longest `timeoutSeconds`. */
export const MAX_TIMEOUT_SECONDS = 3600;
/** How many ended prompts a thread remembers for waits on their `promptId`. */
const ENDED_PROMPTS = 256;

/** How a prompt's run ended: it settled, or its host stopped or failed first. */
type PromptEnd = "done" | "stopped" | "failed";

/** The prompts of one thread: accepted and still running, and the latest ones whose run ended. */
interface Prompts {
  running: Set<string>;
  ended: Map<string, PromptEnd>;
}

/**
 * When each thread last settled (`agent_settled`), since the daemon started, which threads were stopped mid-turn
 * (stopping a thread's host emits no `agent_settled`, so a stop ends the prompt it was working on too), and how the
 * run of each prompt they accepted ended.
 */
export class SettledTimes {
  readonly #at = new Map<string, number>();
  readonly #interrupted = new Set<string>();
  readonly #prompts = new Map<string, Prompts>();
  /** Threads that settled before the daemon started count as settled at its start. */
  readonly #start = Date.now();

  constructor(k: KernelContext) {
    onPromptAccepted(k, (thread, { promptId, handled }) => {
      let prompts = this.#prompts.get(thread.id);
      if (prompts === undefined) {
        prompts = { running: new Set(), ended: new Map() };
        this.#prompts.set(thread.id, prompts);
      }
      if (handled !== true) {
        prompts.running.add(promptId);
        return;
      }
      // No run of the agent follows (a local command): it is done, and the thread settled with it.
      prompts.ended.set(promptId, "done");
      this.#at.set(thread.id, Date.now());
    });
    k.threads.onEvent((thread, event) => {
      if (event.kind === "pi" && event.event.type === "agent_settled") {
        this.#at.set(thread.id, Date.now());
        this.#interrupted.delete(thread.id);
        this.#end(thread.id, "done");
      } else if (event.kind === "process" && event.state.state === "stopped") {
        if (this.inFlight(thread)) this.#interrupted.add(thread.id);
        this.#at.set(thread.id, Date.now());
        this.#end(thread.id, "stopped");
      } else if (event.kind === "process" && event.state.state === "failed") {
        this.#end(thread.id, "failed");
      } else if (event.kind === "process" && event.state.state === "starting") {
        this.#interrupted.delete(thread.id);
      }
    });
  }

  /**
   * Whether a prompt `thread` accepted is still on its way to settling: one heard through `onPromptAccepted` and not
   * ended yet, or a message admitted (its `updatedAt` moved) after its last settle by a path that tells no prompt id
   * (a steer, a job, a live call). A thread's creation moves `updatedAt` too, so a thread used only at its creation
   * has nothing on its way.
   */
  inFlight(thread: ThreadRuntime): boolean {
    if ((this.#prompts.get(thread.id)?.running.size ?? 0) > 0) return true;
    const { updatedAt, createdAt } = thread.row;
    return updatedAt > createdAt && updatedAt > (this.#at.get(thread.id) ?? this.#start);
  }

  /** Whether `thread` was stopped while a prompt was on its way, and has not started again since. */
  interrupted(thread: ThreadRuntime): boolean {
    return this.#interrupted.has(thread.id);
  }

  /** How the run of `thread`'s prompt `promptId` ended, `running` until then; `undefined` for a prompt this daemon
   * does not know (not accepted since it started, or ended too long ago). */
  prompt(thread: ThreadRuntime, promptId: string): PromptEnd | "running" | undefined {
    const prompts = this.#prompts.get(thread.id);
    return prompts?.running.has(promptId) ? "running" : prompts?.ended.get(promptId);
  }

  /** The thread's run ended: so did every prompt it accepted until now. */
  #end(threadId: string, end: PromptEnd): void {
    const prompts = this.#prompts.get(threadId);
    if (prompts === undefined) return;
    for (const promptId of prompts.running) prompts.ended.set(promptId, end);
    prompts.running.clear();
    for (const oldest of prompts.ended.keys()) {
      if (prompts.ended.size <= ENDED_PROMPTS) break;
      prompts.ended.delete(oldest);
    }
  }
}

/** How long a cancel that found no running wait is kept for a wait still on its way. */
export const EARLY_CANCEL_MS = 60_000;

/**
 * The running waits by caller and `waitId`, so an aborted `omfp_thread_wait` ends its kernel wait at once
 * (`agents.thread_wait_cancel`). A cancel that finds no running wait is kept for {@link EARLY_CANCEL_MS}, for a wait
 * still on its way to the kernel; one for a wait that already answered expires with it, so none is kept for good.
 */
export class WaitCancels {
  readonly #running = new Map<string, () => void>();
  /** Cancels that found no running wait, with when they arrived, oldest first. */
  readonly #early = new Map<string, number>();

  constructor(private readonly now: () => number = Date.now) {}

  /** Ends wait `waitId` of thread `caller`, now or as soon as it starts (within {@link EARLY_CANCEL_MS}). */
  cancel(caller: string, waitId: string): void {
    const key = `${caller} ${waitId}`;
    const end = this.#running.get(key);
    if (end !== undefined) {
      end();
      return;
    }
    this.#expire();
    this.#early.delete(key);
    this.#early.set(key, this.now());
  }

  /** Registers `end` for wait `waitId`; `cancelled` when a cancel came first. `forget` removes it. */
  register(caller: string, waitId: string, end: () => void): { cancelled: boolean; forget(): void } {
    this.#expire();
    const key = `${caller} ${waitId}`;
    if (this.#early.delete(key)) return { cancelled: true, forget: () => {} };
    this.#running.set(key, end);
    return { cancelled: false, forget: () => this.#running.delete(key) };
  }

  /** How many cancels are kept for waits not started (for tests). */
  get pending(): number {
    return this.#early.size;
  }

  /** Drops the early cancels older than {@link EARLY_CANCEL_MS}. */
  #expire(): void {
    const oldest = this.now() - EARLY_CANCEL_MS;
    for (const [key, at] of this.#early) {
      if (at > oldest) break;
      this.#early.delete(key);
    }
  }
}

/** Runs one wait of thread `caller`'s agent; a cancel of its `waitId` ends it with `timeout`. */
export async function threadWait(
  k: KernelContext,
  settled: SettledTimes,
  cancels: WaitCancels,
  caller: string,
  raw: unknown,
): Promise<ThreadWaitAnswer> {
  const params = new Params("omfp_thread_wait", raw);
  const threadId = params.string("threadId").trim();
  if (threadId === "") throw params.invalid("`threadId` must be a non-empty string");
  const rawPromptId = params.raw("promptId");
  if (
    rawPromptId !== undefined &&
    rawPromptId !== null &&
    (typeof rawPromptId !== "string" || rawPromptId.trim() === "")
  ) {
    throw params.invalid("`promptId` must be a non-empty string");
  }
  const promptId = typeof rawPromptId === "string" ? rawPromptId.trim() : undefined;
  const waitId = params.optionalString("waitId");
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
  const now = status(thread, settled, promptId);
  if (now !== undefined) return answer(now);
  const { promise, resolve } = Promise.withResolvers<ThreadWaitAnswer>();
  const registered =
    waitId === undefined ? undefined : cancels.register(caller, waitId, () => resolve(answer("timeout")));
  if (registered?.cancelled) return answer("timeout");
  const stop = k.threads.onThreadEvent(threadId, () => {
    const reached = status(thread, settled, promptId);
    if (reached !== undefined) resolve(answer(reached));
  });
  const timer = setTimeout(() => resolve(answer("timeout")), (seconds as number) * 1000);
  try {
    return await promise;
  } finally {
    stop();
    clearTimeout(timer);
    registered?.forget();
  }
}

/** Whether the wait is over, and why; `undefined` while the thread (or the run of prompt `promptId`) works on. */
function status(
  thread: ThreadRuntime,
  settled: SettledTimes,
  promptId: string | undefined,
): ThreadWaitAnswer["status"] | undefined {
  const prompt = promptId === undefined ? undefined : settled.prompt(thread, promptId);
  if (prompt !== undefined && prompt !== "running") return prompt;
  const state = thread.state;
  if (thread.needsAttention) return "needs_attention";
  if (state.process.state === "failed") return "failed";
  if (state.process.state === "stopped" && settled.interrupted(thread)) return "stopped";
  // A known prompt still running ends with its own run, whatever the thread did before it.
  if (prompt === "running") return undefined;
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
