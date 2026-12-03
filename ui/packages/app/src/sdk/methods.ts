/**
 * Workspace methods for widgets and window code (UI-900, #396 decision 2): what a workspace's `init.ts` or a live eval
 * defines with `ctx.methods.define(name, handler)` is called through the protocol's one method `workspace.call
 * { workspaceId, method, params }`, which these hide. {@link useMethod} calls a method of the calling widget's
 * workspace (else the window's current one); {@link callWorkspace} is the same call outside React (window modules
 * get it bound to their workspace as `omfp.callWorkspace`); {@link useDeclaresMethod} tells whether the workspace
 * declares one (its `views/<id>` topic's `methods`), so a window asks only what a plugin answers.
 *
 * The user's init file defines daemon-wide methods in the user host (PRT-456): {@link callUser} calls one through
 * `user.call { method, params }` (window modules get it as `omfp.callUser`), and the plugin learns the calling
 * window (`caller.window`). A plugin tells the windows showing a thread something with a signal
 * (`ctx.threads.signal`, a `signal` transient frame), which {@link onThreadSignal} hears.
 */

import { threadTopic, viewsTopic } from "@omfp/protocol";
import { useCallback, useContext } from "react";
import { currentWorkspaceId, useCurrentWorkspaceId } from "./actions.ts";
import { useSnapshot, useTopic } from "./hooks.ts";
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

/** Calls `method`, a method the user's init file defines (the user host, PRT-456); rejects with the daemon's error. */
export function callUser<R = unknown>(host: OmfpHost, method: string, params?: unknown): Promise<R> {
  // `user.call` answers whatever the method returns.
  return host.client.call("user.call", { method, params: params ?? null }) as Promise<R>;
}

/**
 * Calls `listener` with the `data` of every signal `name` a plugin sends on thread `threadId`
 * (`ctx.threads.signal`) while this window follows the thread; returns its removal.
 */
export function onThreadSignal(
  host: OmfpHost,
  threadId: string,
  name: string,
  listener: (data: unknown) => void,
): () => void {
  const topic = threadTopic(threadId);
  return host.client.onTransient((frame) => {
    if (frame.topic === topic && frame.event.kind === "signal" && frame.event.name === name) {
      listener(frame.event.data);
    }
  });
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

/**
 * Whether workspace `workspaceId` (by default the calling widget's, else the window's current one) declares method
 * `name` now, following its `views/<id>` topic while mounted; `false` without a workspace or before its snapshot.
 */
export function useDeclaresMethod(name: string, workspaceId?: string): boolean {
  const scope = useContext(WidgetScope);
  const current = useCurrentWorkspaceId();
  const id = workspaceId ?? scope?.workspaceId ?? current;
  useTopic(id === undefined ? undefined : viewsTopic(id));
  return useSnapshot((snapshot) => id !== undefined && (snapshot.views.get(id)?.methods?.includes(name) ?? false));
}
