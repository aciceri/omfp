/**
 * What each kind of caller may reach (#396): the methods that need a window's connection are for windows only. An
 * agent's `omfp_call` refuses them before calling (AGT-041), and a workspace host's `kernel.call` (`ctx.call` in init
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
  "subscribe.pending",
  "widgets.report",
  "windows.answer",
  "user.call",
  // Which omfp runs is the user's to say (D-41); an agent stages a release with the `omfp evolve` command.
  "releases.apply",
  "releases.undo",
  "releases.restart",
];

/** Throws `unauthorized` when a workspace's code may not call `method`. */
export function checkWorkspaceCall(method: string): void {
  if (CONNECTION_ONLY.includes(method)) {
    throw new RpcFailure("unauthorized", `\`${method}\` needs a window's connection: a workspace cannot call it`);
  }
}
