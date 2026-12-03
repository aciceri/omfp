/**
 * New MCP servers without asking for a restart (DMN-1097): a thread's session loads its workspace's servers when its
 * host starts, so the daemon remembers what they were then (`fingerprint`: the servers' names and entries) and checks
 * every running thread each second. When they changed (a config file edited, an init file declaring other servers),
 * the thread's host restarts on the same session once the thread is idle: at once when it is, else as soon as it
 * settles with nothing waiting for the user.
 */

import type { KernelContext } from "../../kernel/context.ts";
import type { ThreadRuntime } from "../../kernel/threads.ts";
import type { WorkspaceRuntime } from "../../kernel/workspaces.ts";

/** How often running threads are checked. */
const CHECK_MS = 1_000;

/** Idle: running, settled, nothing waiting for the user. */
function idle(thread: ThreadRuntime): boolean {
  return thread.hostState === "running" && thread.state.settled && thread.state.interactions.length === 0;
}

export function installReload(k: KernelContext, fingerprint: (workspace: WorkspaceRuntime) => Promise<string>): void {
  /** Per running thread, the servers its session loaded. */
  const loaded = new Map<string, string>();
  /** Threads owing a restart, waiting to be idle. */
  const due = new Set<string>();
  const restarting = new Set<string>();

  const restart = (thread: ThreadRuntime) => {
    due.delete(thread.id);
    restarting.add(thread.id);
    k.log(`thread ${thread.id}: its MCP servers changed, restarting it`);
    thread.stop();
    thread
      .start()
      .catch((error: unknown) => k.log(`thread ${thread.id}: restart for MCP failed: ${String(error)}`))
      .finally(() => restarting.delete(thread.id));
  };

  k.threads.onEvent((thread, event) => {
    if (event.kind === "process") {
      if (event.state.state === "running") {
        void fingerprint(thread.workspace).then((print) => {
          if (thread.hostState === "running") loaded.set(thread.id, print);
        });
      } else if (event.state.state !== "starting") {
        loaded.delete(thread.id);
        due.delete(thread.id);
      }
      return;
    }
    if (due.has(thread.id) && idle(thread)) restart(thread);
  });

  let checking = false;
  const check = async () => {
    if (checking) return;
    checking = true;
    try {
      const prints = new Map<WorkspaceRuntime, Promise<string>>();
      for (const [id, print] of loaded) {
        const thread = k.threads.get(id);
        if (thread === undefined || thread.hostState !== "running" || restarting.has(id) || due.has(id)) continue;
        const workspace = thread.workspace;
        let now = prints.get(workspace);
        if (now === undefined) {
          now = fingerprint(workspace);
          prints.set(workspace, now);
        }
        if ((await now) === print) continue;
        if (idle(thread)) restart(thread);
        else due.add(id);
      }
    } catch (error) {
      k.log(`MCP config check failed: ${String(error)}`);
    } finally {
      checking = false;
    }
  };
  const timer = setInterval(() => void check(), CHECK_MS);
  timer.unref();
  k.onStop(() => clearInterval(timer));
}
