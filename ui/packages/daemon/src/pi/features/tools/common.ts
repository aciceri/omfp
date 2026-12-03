/**
 * What the agent tools share (#396): a text result the model reads (with `details` the UI renders), and a kernel call
 * whose failure becomes the tool's error with the protocol's error code (AGT-041: `<code>: <message>`).
 */

import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import { RpcFailure } from "../../../rpc.ts";
import type { ThreadHostContext } from "../../feature.ts";

/** A tool's text answer. */
export function textResult<T>(text: string, details: T): AgentToolResult<T> {
  return { content: [{ type: "text", text }], details };
}

/**
 * The text of a failed call: `<code>: <message>` for a protocol failure, followed by its details as JSON when it has
 * some (the `threadId` of a thread kept after a refused first prompt: the agent can send it again rather than create
 * another), else the message.
 */
export function errorText(error: unknown): string {
  if (error instanceof RpcFailure) {
    const details = error.details === undefined ? "" : ` (details: ${JSON.stringify(error.details)})`;
    return `${error.code}: ${error.message}${details}`;
  }
  return error instanceof Error ? error.message : String(error);
}

/**
 * Calls `method` of the kernel as the thread's agent; a failure throws an `Error` with {@link errorText}, which pi
 * turns into the tool's error result.
 */
export async function callKernel<T>(host: ThreadHostContext, method: string, params: unknown): Promise<T> {
  try {
    return (await host.callKernel(method, params)) as T;
  } catch (error) {
    throw new Error(errorText(error));
  }
}
