/**
 * Agents' calls for plugins (`agent/call`): every call a thread's agent made of a protocol method this daemon has (the
 * `@omfp/protocol` table), once it settled, goes as a `host.agent_call` notice (`AgentCall`) to the user host and to
 * the host of the agent's workspace (each once it runs, started when needed). The copy of its params cuts every
 * string over {@link MAX_STRING_CHARS} characters and redacts `terminals.input`'s `data`. Fire and forget: the call
 * answered already. The kernel's own methods for its hosts are plumbing and are not told. `@omfp/flavor`'s activity
 * log is one listener.
 */

import { METHODS, type MethodName } from "@omfp/protocol";
import { type AgentCall, HostNotices } from "../contracts.ts";
import type { KernelContext } from "../kernel/context.ts";
import { toErrorBody } from "../kernel/errors.ts";

/** Longer strings of told params are cut to this many characters. */
const MAX_STRING_CHARS = 200;

export function install(k: KernelContext): void {
  k.methods.onCalled((method, params, call, error) => {
    if (call.principal.kind !== "agent" || !METHODS.includes(method as MethodName) || !k.methods.has(method)) return;
    const shown =
      method === "terminals.input" && typeof params === "object" && params !== null
        ? { ...params, data: "[redacted]" }
        : params;
    const told: AgentCall = {
      at: Date.now(),
      threadId: call.principal.threadId,
      client: call.client,
      method,
      params: shorten(shown) ?? null,
      error: error === undefined ? null : toErrorBody(error).message,
    };
    k.user.notify(HostNotices.agentCall, told);
    k.threads.get(call.principal.threadId)?.workspace.notify(HostNotices.agentCall, told);
  });
}

/** `value` with every string longer than {@link MAX_STRING_CHARS} characters cut to that many and `…`. */
function shorten(value: unknown): unknown {
  if (typeof value === "string") {
    const chars = [...value];
    return chars.length > MAX_STRING_CHARS ? `${chars.slice(0, MAX_STRING_CHARS).join("")}…` : value;
  }
  if (Array.isArray(value)) return value.map(shorten);
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([key, field]) => [key, shorten(field)]));
  }
  return value;
}
