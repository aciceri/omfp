/**
 * New MCP servers and agent tools without asking for a restart (DMN-1097, DMN-1213): a thread's session loads its
 * workspace's servers and tools when its host starts, so the daemon remembers what they were then (`fingerprint`: the
 * servers' names and entries, the tools' declarations) and checks every running thread each second. When they changed
 * (a config file edited, an init file or an eval declaring others), the thread's host restarts on the same session
 * once the thread is idle (`reloadable`): at once when it is, else as soon as it gets there. Background jobs wake its
 * agent when they end, so a restart waits for them as the idle reaper does.
 *
 * The fingerprint is taken when the host starts (its `starting` event, as the kernel builds its init), never later:
 * what changes while it starts (a workspace's init files finishing meanwhile) may have missed the host, and restarts it.
 */

import type { KernelContext } from "../../kernel/context.ts";
import type { ThreadRuntime } from "../../kernel/threads.ts";
import type { WorkspaceRuntime } from "../../kernel/workspaces.ts";
import { hasPendingWork } from "../lifecycle.ts";
import { isFollowed } from "../plugin-hosts.ts";

/** How often running threads are checked. */
const CHECK_MS = 1_000;

/**
 * Whether a restart loses nothing: the host runs with no call of it in flight (`thread.bash`, a composer `!command`),
 * the agent is settled with no background job running, no plugin follows the thread (a live voice call: a stopped
 * process ends it), and nothing waits for the user (a dialog or a waiting card).
 */
export function reloadable(k: KernelContext, thread: ThreadRuntime): boolean {
  return (
    thread.hostState === "running" &&
    thread.calls === 0 &&
    !isFollowed(k, thread.id) &&
    !thread.needsAttention &&
    !hasPendingWork(k, thread)
  );
}

/** Restarts each idle running thread whose `what` (`fingerprint` of its workspace) changed since its host started. */
export function installReload(
  k: KernelContext,
  what: string,
  fingerprint: (workspace: WorkspaceRuntime) => Promise<string>,
): void {
  /** Per running thread, the fingerprint of what its session loaded. */
  const loaded = new Map<string, string>();
  /** Per starting thread, the fingerprint taken as its host started. */
  const starting = new Map<string, Promise<string>>();
  /** Threads owing a restart, waiting to be idle. */
  const due = new Set<string>();
  const restarting = new Set<string>();

  const restart = (thread: ThreadRuntime) => {
    due.delete(thread.id);
    restarting.add(thread.id);
    k.log(`thread ${thread.id}: its ${what} changed, restarting it`);
    thread.stop();
    thread
      .start()
      .catch((error: unknown) => k.log(`thread ${thread.id}: restart for its ${what} failed: ${String(error)}`))
      .finally(() => restarting.delete(thread.id));
  };

  k.threads.onEvent((thread, event) => {
    if (event.kind === "process") {
      const state = event.state.state;
      if (state === "starting") {
        const print = fingerprint(thread.workspace);
        // Its failure is logged once the host runs.
        void print.catch(() => {});
        starting.set(thread.id, print);
      } else if (state === "running") {
        const print = starting.get(thread.id) ?? fingerprint(thread.workspace);
        starting.delete(thread.id);
        void print.then(
          (value) => {
            if (thread.hostState === "running") loaded.set(thread.id, value);
          },
          (error: unknown) => k.log(`thread ${thread.id}: cannot read its ${what}: ${String(error)}`),
        );
      } else {
        starting.delete(thread.id);
        loaded.delete(thread.id);
        due.delete(thread.id);
      }
      return;
    }
    if (due.has(thread.id) && reloadable(k, thread)) restart(thread);
  });

  let checking = false;
  const check = async () => {
    if (checking) return;
    checking = true;
    try {
      const prints = new Map<WorkspaceRuntime, Promise<string>>();
      for (const [id, print] of loaded) {
        const thread = k.threads.get(id);
        if (thread === undefined || thread.hostState !== "running" || restarting.has(id)) continue;
        if (due.has(id)) {
          // A background job's end is no event of the thread: due threads are retried here too.
          if (reloadable(k, thread)) restart(thread);
          continue;
        }
        const workspace = thread.workspace;
        let now = prints.get(workspace);
        if (now === undefined) {
          now = fingerprint(workspace);
          prints.set(workspace, now);
        }
        if ((await now) === print) continue;
        if (reloadable(k, thread)) restart(thread);
        else due.add(id);
      }
    } catch (error) {
      k.log(`${what} check failed: ${String(error)}`);
    } finally {
      checking = false;
    }
  };
  const timer = setInterval(() => void check(), CHECK_MS);
  timer.unref();
  k.onStop(() => clearInterval(timer));
}
