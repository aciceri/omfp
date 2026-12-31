/**
 * Disposable threads (DMN-1400..DMN-1403): a thread created with `threads.create { ephemeral: true }` (or by a prompt
 * job with `ephemeral`) is deleted, with its session, once a run of its agent settled (`agent_settled`) and nothing
 * waits for it: no dialog or card waits for the user, no background job its agent started runs or has its end on the
 * way, no child of it runs, no call of its host is in flight (its end is checked again too), and no prompt it accepted or result of its children
 * sent to it (or still to send) is on its way to a turn (`awaitsWork`). The check runs again on each later event of the thread or of a child of it, so a
 * thread kept by one of those goes once they are over. The deletion waits for the end of the event's turn of the
 * event loop, so what heard the same `agent_settled` (an `omfp_thread_wait`, a prompt job's run) reads the thread
 * first. A daemon start deletes the disposable threads a stop left behind, unless their turn was interrupted (that
 * turn continues, DMN-373, and settles again).
 */

import type { KernelContext } from "../kernel/context.ts";
import type { ThreadRuntime } from "../kernel/threads.ts";
import { hasPendingWork } from "./lifecycle.ts";
import { awaitsWork, runningChildren } from "./subagents.ts";
import { deleteThread } from "./threads/manage.ts";

/** Whether nothing waits for `thread` any more: it may go. */
export function disposable(k: KernelContext, thread: ThreadRuntime): boolean {
  return (
    thread.state.interactions.length === 0 &&
    !thread.needsAttention &&
    thread.calls === 0 &&
    !hasPendingWork(k, thread) &&
    !awaitsWork(k, thread) &&
    runningChildren(k, thread.id).length === 0
  );
}

export function install(k: KernelContext): void {
  /** The disposable threads a run of which settled, waiting to go. */
  const settled = new Set<string>();
  let stopped = false;
  const consider = (thread: ThreadRuntime) => {
    if (stopped || !settled.has(thread.id) || k.threads.get(thread.id) !== thread) return;
    if (!disposable(k, thread)) {
      // A call of its host ending emits no event of its own (a title request outlasting the turn): look again then.
      if (thread.calls > 0) void thread.callsDone().then(() => later(thread));
      return;
    }
    settled.delete(thread.id);
    k.log(`thread ${thread.id}: disposable, its run settled: deleted`);
    deleteThread(k, thread).catch((error: unknown) =>
      k.log(`cannot delete disposable thread ${thread.id}: ${String(error)}`),
    );
  };
  function later(thread: ThreadRuntime): void {
    setTimeout(() => consider(thread), 0);
  }
  const stop = k.threads.onEvent((thread, event) => {
    if (thread.row.ephemeral) {
      if (event.kind === "pi" && event.event.type === "agent_settled") settled.add(thread.id);
      if (settled.has(thread.id)) later(thread);
    }
    const parent = thread.row.parentThreadId === null ? undefined : k.threads.get(thread.row.parentThreadId);
    if (parent?.row.ephemeral === true && settled.has(parent.id)) later(parent);
  });
  k.onStop(() => {
    stopped = true;
    stop();
  });
  k.threads.onRestore((threads) => {
    for (const thread of threads) {
      if (thread.row.ephemeral && thread.row.interruptedAt === null) {
        settled.add(thread.id);
        later(thread);
      }
    }
  });
}
