/**
 * Turns a daemon stop or a crash of a thread host interrupted (DMN-1071, DMN-371..DMN-374, PRT-229, PRT-230): when the
 * daemon stops, every thread whose agent had work under way (mid-turn, queued work, a running background job:
 * `hasPendingWork`) is marked with the stop time; a host exiting on its own while its thread was unsettled marks
 * it with the exit time. The mark is the summary's `interruptedAt`, kept in the store through restarts until
 * `thread.resume` takes it (sending the agent a notice of what happened) or any message to the thread clears it.
 * Stopping a thread (`thread.stop`, a restart, the idle reaper) never marks it.
 *
 * A daemon that exits without its stop path (a kill, a crash) runs no `onStop` (DMN-1370): so every run under way is
 * written down in `thread_runs` when it starts (pi's `agent_start` unsettling the thread) and erased when it is over
 * (settled, aborted, or its host stopped or exited, which settles it); the clean stop, having marked what it cut,
 * erases them all. A run still written down at the next start was cut by the daemon's exit: its thread is marked with
 * that start's time, as a daemon stop marks it (same cause, same notice), unless it carries a mark already.
 *
 * With `threads.autoResume` (DMN-1228, DMN-1229, DMN-2043) the daemon resumes marks itself, as `thread.resume` does:
 * every marked independent thread (Pi when Pi is enabled, and native threads on Claude Code, Codex or Antigravity,
 * including under `--no-pi`) once the user host's settings are loaded at start, and a thread its host's crash marked
 * once the supervisor restarted that host, at most `autoResumeCrashLimit` times within the window (on
 * `DaemonOptions.clock`); past it the mark stays for the user. Native threads with an unresolved pending journal
 * receipt fail startup with `UnresolvedTurn` and keep their mark without replaying (DMN-1734).
 */

import type { Taken } from "../../agent/conversation.ts";
import type { KernelContext } from "../../kernel/context.ts";
import type { ThreadRuntime } from "../../kernel/threads.ts";
import { RpcFailure } from "../../rpc.ts";
import { systemClock } from "../jobs/clock.ts";
import { hasPendingWork } from "../lifecycle.ts";
import { autoResumeSettings } from "../settings.ts";
import { promptAccepted } from "../threads.ts";

/** What `thread.resume` sends after a daemon stop (DMN-372). */
export const RESUME_NOTICE =
  "[omfp] Your previous turn was interrupted by a daemon restart: omfp stopped your agent process while you were " +
  "working, so the tool calls running then (commands, waits, subagents) were cut off and their results are lost. " +
  "Check what was in progress and continue.";

/** What `thread.resume` sends after the thread's host exited on its own (DMN-372). */
export const CRASH_RESUME_NOTICE =
  "[omfp] Your previous turn was interrupted because your agent process exited unexpectedly (a crash, or a kill for " +
  "lack of memory) while you were working, so the tool calls running then (commands, waits, subagents) were cut off " +
  "and their results are lost. Check what was in progress and continue.";

/** Maximum threads auto-resumed concurrently at daemon startup to avoid spawning a burst of native CLIs at once. */
const MAX_CONCURRENT_AUTO_RESUMES = 4;

type Cause = "daemon_stop" | "crash";

const MIGRATIONS = [
  `CREATE TABLE thread_interruptions (
    thread_id TEXT PRIMARY KEY,
    cause TEXT NOT NULL
  )`,
  // The runs under way, erased once over: one left at a start was cut by a daemon exit (DMN-1370).
  `CREATE TABLE thread_runs (
    thread_id TEXT PRIMARY KEY,
    started_at INTEGER NOT NULL
  )`,
];

/** Each kernel's start-time pass of `threads.autoResume`, settled once its resumes were tried. */
const startResumes = new WeakMap<KernelContext, Promise<void>>();

/**
 * Settles once the user's declarations said whether to resume the interrupted turns the last run left, and those were
 * resumed as far as they could be: a thread not running then is not resumed by the daemon. Installed with the
 * `threads` feature, before the features that wait for it.
 */
export function resumedAtStart(k: KernelContext): Promise<void> {
  return startResumes.get(k) ?? Promise.resolve();
}

export function installInterruptions(k: KernelContext): void {
  k.store.migrate("thread_interruptions", MIGRATIONS);
  /** Whether each thread was settled after its last event. */
  const settled = new Map<string, boolean>();
  /** Threads a crash of their host marked, resumed once it runs again when `threads.autoResume` is on. */
  const crashed = new Set<string>();
  /** When each thread was resumed after a crash, the times within the window. */
  const crashResumes = new Map<string, number[]>();
  const clock = k.options.clock ?? systemClock;
  let stopping = false;
  const runStarted = k.store.db.query(
    "INSERT INTO thread_runs (thread_id, started_at) VALUES ($id, $at) ON CONFLICT (thread_id) DO NOTHING",
  );
  const runOver = k.store.db.query("DELETE FROM thread_runs WHERE thread_id = $id");
  const recordRun = (thread: ThreadRuntime, running: boolean): void => {
    try {
      if (running) runStarted.run({ id: thread.id, at: Date.now() });
      else runOver.run({ id: thread.id });
    } catch (error) {
      k.log(`thread ${thread.id}: cannot record its run: ${String(error)}`);
    }
  };
  markCutRuns(k);

  const autoResume = async (thread: ThreadRuntime): Promise<void> => {
    if (
      (k.options.pi === false && !thread.row.harness) ||
      thread.row.swarmId ||
      thread.row.archivedAt !== null ||
      stopping ||
      thread.row.interruptedAt === null ||
      k.threads.get(thread.id) !== thread
    )
      return;
    await resume(k, thread).catch((error: unknown) => k.log(`thread ${thread.id}: cannot resume: ${String(error)}`));
  };
  const resumeAfterCrash = async (thread: ThreadRuntime): Promise<void> => {
    const settings = await autoResumeSettings(k);
    if (!settings.enabled || thread.row.interruptedAt === null) return;
    const now = clock.now();
    const recent = (crashResumes.get(thread.id) ?? []).filter((at) => now - at < settings.crashWindowMs);
    if (recent.length >= settings.crashLimit) {
      crashResumes.set(thread.id, recent);
      k.log(`thread ${thread.id}: its host keeps crashing, its interrupted turn is left for the user`);
      return;
    }
    crashResumes.set(thread.id, [...recent, now]);
    await autoResume(thread);
  };

  k.threads.onEvent((thread, event) => {
    const before = settled.get(thread.id) ?? true;
    settled.set(thread.id, thread.state.settled);
    if (before !== thread.state.settled && !stopping) recordRun(thread, !thread.state.settled);
    if (event.kind !== "process") return;
    if (event.state.state === "failed" && !before) {
      mark(k, thread, "crash");
      crashed.add(thread.id);
    } else if (event.state.state === "running" && crashed.delete(thread.id)) {
      void resumeAfterCrash(thread);
    }
  });
  k.threads.onStopped((thread, how) => {
    crashed.delete(thread.id);
    if (how === "remove") {
      crashResumes.delete(thread.id);
      recordRun(thread, false);
    }
  });
  k.onStop(() => {
    stopping = true;
    for (const thread of k.threads.list()) {
      const live = thread.hostState === "running" || thread.hostState === "starting";
      if (live && hasPendingWork(k, thread)) mark(k, thread, "daemon_stop");
    }
    // What the stop cut is marked: nothing is left for the next start to find (DMN-1370).
    try {
      k.store.db.run("DELETE FROM thread_runs");
    } catch (error) {
      k.log(`cannot erase the runs under way: ${String(error)}`);
    }
  });

  // At start, once the user's declarations say whether: every turn the last run left interrupted (a crash marking a
  // thread meanwhile is the crash path's, under its limit).
  const marked = k.threads.list().filter((thread) => thread.row.interruptedAt !== null);
  startResumes.set(
    k,
    autoResumeSettings(k).then(async ({ enabled }) => {
      if (enabled) await runBounded(marked, MAX_CONCURRENT_AUTO_RESUMES, autoResume);
    }),
  );
}

/** Runs `work` over `items` with at most `limit` concurrent invocations. */
async function runBounded<T>(items: readonly T[], limit: number, work: (item: T) => Promise<void>): Promise<void> {
  if (items.length === 0) return;
  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = next++;
      const item = items[index];
      if (item === undefined) return;
      await work(item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

/**
 * Marks the threads whose run the last daemon left under way, cut by its exit without a stop (DMN-1370), unless they
 * carry a mark already; erases those runs.
 */
function markCutRuns(k: KernelContext): void {
  const runs = k.store.db.query<{ threadId: string }, []>("SELECT thread_id AS threadId FROM thread_runs").all();
  if (runs.length === 0) return;
  const at = Date.now();
  for (const { threadId } of runs) {
    const thread = k.threads.get(threadId);
    if (thread === undefined || thread.row.interruptedAt !== null) continue;
    k.log(`thread ${threadId}: its turn was cut by a daemon exit`);
    mark(k, thread, "daemon_stop", at);
  }
  k.store.db.run("DELETE FROM thread_runs");
}

/** A message reached the thread's agent: its interrupted turn, if any, is continued (DMN-373). */
export function clearInterrupted(k: KernelContext, thread: ThreadRuntime): void {
  if (thread.row.interruptedAt === null) return;
  k.store.db.query("DELETE FROM thread_interruptions WHERE thread_id = $id").run({ id: thread.id });
  k.threads.update(thread.id, { interruptedAt: null });
}

/**
 * `thread.resume` (DMN-372): takes the thread's mark and sends the notice of its cause as a prompt (a follow-up while
 * the agent works), heard as any accepted prompt (`onPromptAccepted`); `conflict` without a mark. The mark comes back
 * when the prompt fails.
 */
export async function resume(k: KernelContext, thread: ThreadRuntime): Promise<{ promptId: string }> {
  const at = thread.row.interruptedAt;
  if (at === null) throw new RpcFailure("conflict", `thread ${thread.id} has no interrupted turn to resume`);
  const row = k.store.db
    .query<{ cause: string }, { id: string }>("SELECT cause FROM thread_interruptions WHERE thread_id = $id")
    .get({ id: thread.id });
  const cause: Cause = row?.cause === "crash" ? "crash" : "daemon_stop";
  clearInterrupted(k, thread);
  let accepted: Taken;
  try {
    accepted = await thread.conversation.say({
      text: cause === "crash" ? CRASH_RESUME_NOTICE : RESUME_NOTICE,
      when: thread.state.settled ? "alone" : "after",
    });
  } catch (error) {
    mark(k, thread, cause, at);
    throw error;
  }
  promptAccepted(k, thread, accepted);
  return accepted;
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
