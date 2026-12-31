/** The helper's handshake proves transport, the harness reports which tools reached this thread (DMN-1815). */
import { isObject } from "@omfp/core";
import { RpcFailure } from "../rpc.ts";
import { installations } from "./installations.ts";
import { tools } from "./tools.ts";

const required = Object.freeze(tools.map((tool) => tool.name));
function state(kind: keyof typeof installations, raw: unknown, startupReady?: boolean) {
  if (!Array.isArray(raw) || raw.length > 1024) return "unavailable";
  const listed = raw.filter((server) => isObject(server) && server.name === "omfp");
  if (listed.length !== 1) return "unavailable";
  const server: unknown = listed[0];
  if (!isObject(server)) return "unavailable";
  return installations[kind].state(server, required, startupReady);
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

export async function requireTools(
  kind: keyof typeof installations,
  signal: AbortSignal,
  inspect: () => Promise<unknown>,
  startupReady?: () => boolean,
) {
  // The helper may answer tools/list before the SDK has applied the list. Only a pending
  // connection can recover here. Never retry a denial, a missing tool or a malformed status.
  if (
    (await observe(
      signal,
      async () => state(kind, await inspect(), startupReady?.()),
      (status) => status === "pending",
    )) !== "ready"
  )
    throw new RpcFailure(
      "unsupported",
      "The harness could not confirm the OMFP tools for this thread. No prompt was sent. Check the MCP connection and profile before retrying.",
    );
}
