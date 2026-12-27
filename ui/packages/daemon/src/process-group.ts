/**
 * A command started as leader of a fresh process group owns its helpers too (DMN-1790, DMN-1791).
 * Cancellation and leader exit can race. Both callers wait on the same retirement, even if a helper
 * has inherited stdout. A process that leaves this group is outside its reach.
 */
type Leader = Pick<Bun.Subprocess, "pid" | "kill" | "exitCode" | "signalCode">;

export const OUTPUT_GRACE_MS = 750;

export function retireGroup(child: Leader, graceMs: number) {
  let retirement: Promise<void> | undefined;
  let group = true;
  function signal(value: NodeJS.Signals | 0) {
    // Once the group has disappeared its number can be reused. Do not send it another signal.
    if (group) {
      try {
        process.kill(-child.pid, value);
        return true;
      } catch {
        group = false;
      }
    }
    if (child.exitCode !== null || child.signalCode !== null) return false;
    if (value) child.kill(value);
    return true;
  }
  async function stop() {
    if (graceMs > 0) {
      if (!signal("SIGTERM")) return;
      const until = performance.now() + graceMs;
      while (performance.now() < until) {
        await Bun.sleep(20);
        if (!signal(0)) return;
      }
    }
    signal("SIGKILL");
  }
  return () => (retirement ??= stop());
}
