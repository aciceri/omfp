/**
 * Workspace methods for widgets and window code (UI-900, #396 decision 2): what a workspace's `init.ts` or a live eval
 * defines with `ctx.methods.define(name, handler)` is called through the protocol's one method `workspace.call
 * { workspaceId, method, params }`, which these hide. {@link useMethod} calls a method of the calling widget's
 * workspace (else the window's current one); {@link callWorkspace} is the same call outside React (window modules
 * get it bound to their workspace as `omfp.callWorkspace`).
 */

import { useCallback, useContext } from "react";
import { currentWorkspaceId } from "./actions.ts";
import { type OmfpHost, useHost } from "./host.tsx";
import { WidgetScope } from "./widget.ts";

/** Calls `method` of workspace `workspaceId` with `params`; resolves to its result, rejects with the daemon's error. */
export function callWorkspace<R = unknown>(
  host: OmfpHost,
  workspaceId: string | undefined,
  method: string,
  params?: unknown,
): Promise<R> {
  if (workspaceId === undefined) {
    return Promise.reject(new Error(`cannot call ${method}: no workspace`));
  }
  // `workspace.call` answers whatever the workspace's method returns.
  return host.client.call("workspace.call", { workspaceId, method, params: params ?? null }) as Promise<R>;
}

/**
 * The workspace method `name` as a function: `const greet = useMethod<{ name: string }, string>("hello")`, then
 * `await greet({ name })`. It calls the method of the widget's workspace (the window's current workspace outside a
 * widget); the function stays the same while the name and the workspace do.
 */
export function useMethod<P = unknown, R = unknown>(name: string): (params?: P) => Promise<R> {
  const host = useHost();
  const scope = useContext(WidgetScope);
  const workspaceId = scope?.workspaceId;
  return useCallback(
    (params?: P) => callWorkspace<R>(host, workspaceId ?? currentWorkspaceId(host), name, params),
    [host, workspaceId, name],
  );
}
