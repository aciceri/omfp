/**
 * The idle reaper (DMN-034, DMN-356): a thread's host that nobody watches (PRT-025; a subscription kept with
 * `watch: false` does not count, PRT-222) and that has nothing to do is stopped once unused for
 * `DaemonOptions.idleTimeoutMs` (default 15 minutes, `0` never), so the daemon's memory stays bounded however many
 * threads were opened. Nothing to do: its agent is settled, no dialog waits for the user, no plugin follows it
 * (`ctx.threads.follow`, DMN-1226: a live voice call acts on it), none of the background jobs its agent started runs (AGT-324: their ends would wake it), and no call of its host is in flight. Unused for: since its last event, call of its host, or
 * subscription that ended or stopped watching. The stop is a plain stop (`process` `stopped`): it marks no turn
 * interrupted (DMN-374) and leaves the thread's jobs and terminals alone; the subscriptions that only keep the thread
 * stay and receive it. The host starts again, resuming its session, when something needs it (DMN-070).
 *
 * A thread whose host is stopped and that nothing follows (no subscription, no call, nothing needing the user), unused
 * for the timeout as well, gives its conversation back (DMN-365, `ThreadRuntime.release`): its topic log and reduced
 * state are dropped, its row and index summary stay, and showing it again reads its session file.
 *
 * The reaper looks every quarter of the timeout (between 1 s and 1 min) on `DaemonOptions.clock`, as the Rust daemon
 * did, so a host goes at most that much later than its timeout.
 */

import type { KernelContext } from "../kernel/context.ts";
import type { ThreadRuntime } from "../kernel/threads.ts";
import { systemClock } from "./jobs/clock.ts";
import { agentJobsOf } from "./jobs.ts";
import { isFollowed } from "./plugin-hosts.ts";

/** The default idle timeout (DMN-034). */
export const DEFAULT_IDLE_TIMEOUT_MS = 15 * 60_000;

/**
 * Whether `thread`'s agent has work under way: its turn runs, or a background job its agent started runs or has its
 * end on its way to it (that end wakes it, AGT-324). A daemon stop cuts that work (DMN-1071). Its subagents run in
 * threads of their own (AGT-422).
 */
export function hasPendingWork(k: KernelContext, thread: ThreadRuntime): boolean {
  return !thread.state.settled || agentJobsOf(k)?.pending(thread.id) === true;
}

/** Whether `thread`'s host runs with nothing to do (see the module's comment), whoever watches it. */
export function hasNothingToDo(k: KernelContext, thread: ThreadRuntime): boolean {
  const state = thread.state;
  return (
    thread.hostState === "running" &&
    state.process.state === "running" &&
    state.interactions.length === 0 &&
    !isFollowed(k, thread.id) &&
    thread.calls === 0 &&
    !hasPendingWork(k, thread)
  );
}

export function install(k: KernelContext): void {
  k.busy.add(() =>
    k.threads
      .list()
      .some(
        (thread) =>
          thread.hostState !== "stopped" &&
          (thread.state.interactions.length > 0 || thread.calls > 0 || hasPendingWork(k, thread)),
      ),
  );
  const timeout = k.options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  if (timeout <= 0) return;
  const clock = k.options.clock ?? systemClock;
  const period = Math.min(Math.max(timeout / 4, 1_000), 60_000);
  let cancel = clock.at(clock.now() + period, function tick() {
    reap(k, timeout, clock.now());
    cancel = clock.at(clock.now() + period, tick);
  });
  k.onStop(() => cancel());
}

/** Stops the hosts idle for `timeout` at `now`; releases the conversations of threads dormant as long. */
function reap(k: KernelContext, timeout: number, now: number): void {
  for (const thread of k.threads.list()) {
    if (thread.watched || now - thread.lastUsed < timeout) continue;
    if (thread.hostState === "stopped") {
      thread.release();
    } else if (hasNothingToDo(k, thread)) {
      k.log(`thread ${thread.id}: stopping its idle host`);
      thread.stop();
    }
  }
}
