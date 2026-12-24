/** DMN-1746, DMN-1791. Bound Git metadata. Build output and the user's command line can contain secrets, so neither enters a run receipt. */
import { isObject } from "@omfp/core";
import { OUTPUT_GRACE_MS, retireGroup } from "../process-group.ts";
import { RpcFailure } from "../rpc.ts";

export function gitProblem(operation: string, reason: string, exit?: number, signal?: string | number | null) {
  return new RpcFailure(
    "conflict",
    `The integration could not complete ${operation}. Check the saved publication state, repository and configured checks before retrying.`,
    Object.freeze({ operation, reason, exit: exit ?? null, signal: signal ?? null }),
  );
}
export async function execute(
  cwd: string,
  signal: AbortSignal,
  argv: readonly string[],
  operation: string,
  metadata = false,
) {
  if (signal.aborted) throw gitProblem(operation, "cancelled");
  const env: Record<string, string> = { GIT_TERMINAL_PROMPT: "0", GIT_NO_REPLACE_OBJECTS: "1", LC_ALL: "C" };
  for (const key of [
    "PATH",
    "HOME",
    "TMPDIR",
    "LANG",
    "USER",
    "LOGNAME",
    "SSH_AUTH_SOCK",
    "SSL_CERT_DIR",
    "SSL_CERT_FILE",
    "XDG_CONFIG_HOME",
  ]) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  let child: Bun.Subprocess<"ignore", "pipe", "ignore">;
  try {
    child = Bun.spawn([...argv], { cwd, detached: true, stdin: "ignore", stdout: "pipe", stderr: "ignore", env });
  } catch (cause) {
    const code =
      isObject(cause) && typeof cause.code === "string" && /^E[A-Z]{1,16}$/.test(cause.code)
        ? cause.code
        : "unavailable";
    throw gitProblem(operation, code);
  }
  const reader = child.stdout.getReader();
  // An interrupted check or push must not continue through a graceful shutdown period.
  const retire = retireGroup(child, 0);
  let failure: string | undefined;
  function cancel(reason: string) {
    if (failure) return;
    failure = reason;
    void retire();
    void reader.cancel().catch(() => undefined);
  }
  const stop = () => cancel("cancelled");
  const deadline = setTimeout(() => cancel("timeout"), operation === "checks" ? 10 * 60_000 : 60_000);
  let drain: Timer | undefined;
  const exited = child.exited.then(async (code) => {
    await retire();
    drain = setTimeout(() => cancel("output timeout"), OUTPUT_GRACE_MS);
    return code;
  });
  signal.addEventListener("abort", stop, { once: true });
  try {
    const output = Buffer.alloc(metadata ? 8192 : 0);
    let length = 0;
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        if (!metadata) continue;
        if (length + chunk.value.length > output.length) {
          cancel("output bound");
          break;
        }
        output.set(chunk.value, length);
        length += chunk.value.length;
      }
    } catch {
      cancel("read error");
    }
    const exit = await exited;
    if (failure || child.signalCode) throw gitProblem(operation, failure ?? "signal", exit, child.signalCode);
    return Object.freeze({ exit, text: output.toString("utf8", 0, length).replace(/\n$/, "") });
  } finally {
    signal.removeEventListener("abort", stop);
    clearTimeout(deadline);
    clearTimeout(drain);
    reader.releaseLock();
  }
}
