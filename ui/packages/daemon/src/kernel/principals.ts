/**
 * What each kind of caller may reach (#396): the methods that need a window's connection are for windows only. An
 * agent's `omfp_call` refuses them before calling (AGT-042), and a workspace host's `kernel.call` (`ctx.call` in init
 * files and evals) is answered `unauthorized` (DMN-1201), checked here in the kernel since code in the host could post
 * the call itself.
 */

import { RpcFailure } from "../rpc.ts";

/** The methods that need a window's connection. */
export const CONNECTION_ONLY: readonly string[] = [
  "system.hello",
  "subscribe",
  "unsubscribe",
  "watch",
  "widgets.report",
  "windows.answer",
  "thread.live_connect",
  "thread.live_start",
];

/** Throws `unauthorized` when a workspace's code may not call `method`. */
export function checkWorkspaceCall(method: string): void {
  if (CONNECTION_ONLY.includes(method)) {
    throw new RpcFailure("unauthorized", `\`${method}\` needs a window's connection: a workspace cannot call it`);
  }
}
