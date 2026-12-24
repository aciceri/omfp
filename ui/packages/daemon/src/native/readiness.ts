/** The helper's handshake proves transport, the harness reports which tools reached this thread (DMN-1765). */
import { isObject } from "@omfp/core";
import { RpcFailure } from "../rpc.ts";
import { tools } from "./tools.ts";

type State = "pending" | "ready" | "unavailable";
function state(kind: "claude" | "codex", raw: unknown): State {
  if (!Array.isArray(raw) || raw.length > 1024) return "unavailable";
  const listed = raw.filter((server) => isObject(server) && server.name === "omfp");
  if (listed.length !== 1) return "unavailable";
  const server: unknown = listed[0];
  if (!isObject(server)) return "unavailable";
  const available = server.tools;
  if (kind === "claude") {
    if (server.status === "pending") return "pending";
    if (server.status !== "connected" || !Array.isArray(available) || available.length > 128) return "unavailable";
    return tools.every(({ name }) => available.some((t) => isObject(t) && t.name === name)) ? "ready" : "unavailable";
  }
  if (server.runtimeStatus === "starting") return "pending";
  return server.runtimeStatus === "connected" &&
    isObject(available) &&
    tools.every(({ name }) => Object.hasOwn(available, name) && isObject(available[name]))
    ? "ready"
    : "unavailable";
}

/** A cancelled read can finish after its caller. Ignore its answer and never let it release a prompt (DMN-1767). */
export async function observe<T>(
  signal: AbortSignal | undefined,
  inspect: () => Promise<T>,
  pending?: (value: T) => boolean,
): Promise<T | undefined> {
  const stopped = Promise.withResolvers<undefined>();
  let expired = false;
  let delay: Timer | undefined;
  const stop = () => {
    expired = true;
    stopped.resolve(undefined);
  };
  const timer = setTimeout(stop, 6000);
  signal?.addEventListener("abort", stop, { once: true });
  try {
    for (let ms = 20; !expired && !signal?.aborted; ms *= 2) {
      // Invoke now so that no probe starts after a synchronous stop.
      let value: T | undefined;
      try {
        value = await Promise.race([inspect(), stopped.promise]);
      } catch {
        return;
      }
      if (expired || value === undefined) return;
      if (!pending?.(value)) return value;
      await Promise.race([
        stopped.promise,
        new Promise<void>((done) => {
          delay = setTimeout(done, ms);
        }),
      ]);
    }
    return undefined;
  } finally {
    clearTimeout(timer);
    clearTimeout(delay);
    signal?.removeEventListener("abort", stop);
  }
}

export async function requireTools(kind: "claude" | "codex", signal: AbortSignal, inspect: () => Promise<unknown>) {
  // The helper may answer tools/list before the SDK has applied the list. Only a pending
  // connection can recover here. Never retry a denial, a missing tool or a malformed status.
  if (
    (await observe(
      signal,
      async () => state(kind, await inspect()),
      (status) => status === "pending",
    )) !== "ready"
  )
    throw new RpcFailure(
      "unsupported",
      "The harness could not confirm the OMFP tools for this thread. No prompt was sent. Check the MCP connection and profile before retrying.",
    );
}
