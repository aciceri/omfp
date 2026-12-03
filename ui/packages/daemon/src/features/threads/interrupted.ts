/**
 * Turns a daemon stop or a crash of a thread host interrupted (DMN-370..DMN-374, DMN-377, PRT-229, PRT-230): when the
 * daemon stops, every thread whose agent had work under way (mid-turn, queued work, a running subagent or background
 * job: `hasPendingWork`) is marked with the stop time; a host exiting on its own while its thread was unsettled marks
 * it with the exit time. The mark is the summary's `interruptedAt`, kept in the store through restarts until
 * `thread.resume` takes it (sending the agent a notice of what happened) or any message to the thread clears it.
 * Stopping a thread (`thread.stop`, a restart, the idle reaper) never marks it.
 */

import type { KernelContext } from "../../kernel/context.ts";
import type { ThreadRuntime } from "../../kernel/threads.ts";
import { RpcFailure } from "../../rpc.ts";
import { hasPendingWork } from "../lifecycle.ts";

/** What `thread.resume` sends after a daemon stop (DMN-372). */
export const RESUME_NOTICE =
  "[omfp] Your previous turn was interrupted by a daemon restart: omfp stopped your agent process while you were " +
  "working, so the tool calls running then (commands, waits, subagents) were cut off and their results are lost. " +
  "Check what was in progress and continue.";

/** What `thread.resume` sends after the thread's host exited on its own (DMN-372, DMN-377). */
export const CRASH_RESUME_NOTICE =
  "[omfp] Your previous turn was interrupted because your agent process exited unexpectedly (a crash, or a kill for " +
  "lack of memory) while you were working, so the tool calls running then (commands, waits, subagents) were cut off " +
  "and their results are lost. Check what was in progress and continue.";

type Cause = "daemon_stop" | "crash";

const MIGRATIONS = [
  `CREATE TABLE thread_interruptions (
    thread_id TEXT PRIMARY KEY,
    cause TEXT NOT NULL
  )`,
];

export function installInterruptions(k: KernelContext): void {
  k.store.migrate("thread_interruptions", MIGRATIONS);
  /** Whether each thread was settled after its last event. */
  const settled = new Map<string, boolean>();
  k.threads.onEvent((thread, event) => {
    const before = settled.get(thread.id) ?? true;
    settled.set(thread.id, thread.state.settled);
    if (event.kind === "process" && event.state.state === "failed" && !before) mark(k, thread, "crash");
  });
  k.onStop(() => {
    for (const thread of k.threads.list()) {
      const live = thread.hostState === "running" || thread.hostState === "starting";
      if (live && hasPendingWork(k, thread)) mark(k, thread, "daemon_stop");
    }
  });
}

/** A message reached the thread's agent: its interrupted turn, if any, is continued (DMN-373). */
export function clearInterrupted(k: KernelContext, thread: ThreadRuntime): void {
  if (thread.row.interruptedAt === null) return;
  k.store.db.query("DELETE FROM thread_interruptions WHERE thread_id = $id").run({ id: thread.id });
  k.threads.update(thread.id, { interruptedAt: null });
}

/**
 * `thread.resume` (DMN-372): takes the thread's mark and sends the notice of its cause as a prompt (a follow-up while
 * the agent works); `conflict` without a mark. The mark comes back when the prompt fails.
 */
export async function resume(k: KernelContext, thread: ThreadRuntime): Promise<{ promptId: string }> {
  const at = thread.row.interruptedAt;
  if (at === null) throw new RpcFailure("conflict", `thread ${thread.id} has no interrupted turn to resume`);
  const row = k.store.db
    .query<{ cause: string }, { id: string }>("SELECT cause FROM thread_interruptions WHERE thread_id = $id")
    .get({ id: thread.id });
  const cause: Cause = row?.cause === "crash" ? "crash" : "daemon_stop";
  clearInterrupted(k, thread);
  try {
    return await thread.prompt({
      text: cause === "crash" ? CRASH_RESUME_NOTICE : RESUME_NOTICE,
      ...(thread.state.settled ? {} : { behavior: "followUp" as const }),
    });
  } catch (error) {
    mark(k, thread, cause, at);
    throw error;
  }
}

/** Marks the thread's turn interrupted by `cause` at `at` (now by default); a failure is only logged. */
function mark(k: KernelContext, thread: ThreadRuntime, cause: Cause, at = Date.now()): void {
  try {
    k.store.db
      .query(
        `INSERT INTO thread_interruptions (thread_id, cause) VALUES ($id, $cause)
         ON CONFLICT (thread_id) DO UPDATE SET cause = $cause`,
      )
      .run({ id: thread.id, cause });
    k.threads.update(thread.id, { interruptedAt: at });
  } catch (error) {
    k.log(`thread ${thread.id}: cannot mark its turn interrupted: ${String(error)}`);
  }
}
