/**
 * Make agent shell commands the preferred OOM victims on Linux (DMN-1451).
 * The shell writes its own score before running the command, and its children inherit it. The daemon's score
 * never changes. Suppress errors even when procfs cannot be opened (e.g. in a sandbox).
 */

export function oomCommandPrefix(platform = process.platform): string | undefined {
  return platform === "linux" ? "{ printf '1000\\n' > /proc/self/oom_score_adj; } 2>/dev/null || :" : undefined;
}

export function preferCommandForOom(command: string): string {
  const prefix = oomCommandPrefix();
  return prefix === undefined ? command : `${prefix}\n${command}`;
}
