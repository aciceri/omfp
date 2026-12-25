/** One checked interface for native workers to ask for OMFP tools. No caller-supplied principal (DMN-1738). */
import { decode, isObject } from "@omfp/core";
import { LONG_CALL_DEADLINE_MS } from "../agent/conversation.ts";
import { asking, nothing, request } from "../capability.ts";
import type { Endpoint } from "../rpc.ts";
import { openBridge } from "./bridge.ts";
import { type Invocation, invocation } from "./tools.ts";

const id = decode.where(decode.str, (s) => /^[a-f0-9-]{36}$/.test(s));
function read(value: unknown): Invocation {
  if (!isObject(value)) return decode.fail();
  return invocation({ name: value.name, arguments: value.input });
}
export const WorkspaceTools = Object.freeze({
  invoke: request("kernel.native_tool", decode.struct({ id, tool: read }), decode.str, LONG_CALL_DEADLINE_MS),
  cancel: request("kernel.native_cancel", id, nothing),
});

export function connectBridge(endpoint: Endpoint, onInvocation?: () => void) {
  const kernel = asking(WorkspaceTools, (name, input, deadline) => endpoint.call(name, input, deadline));
  return openBridge(async (tool, signal) => {
    // The helper and the agent's event stream use independent pipes.
    onInvocation?.();
    const id = crypto.randomUUID();
    const cancel = () => {
      void kernel.cancel(id).catch(() => {});
    };
    signal.addEventListener("abort", cancel, { once: true });
    try {
      return await kernel.invoke({ id, tool });
    } finally {
      signal.removeEventListener("abort", cancel);
    }
  });
}
