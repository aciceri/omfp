/**
 * Approvals, kernel side (decision 7, DMN-952..DMN-956): each thread has an approval mode (`ApprovalMode`, default
 * `yolo`), kept in the table `thread_approvals`; before every tool call the thread's host asks `approvals.decide`
 * (its own thread only), which answers the mode and the decision of the workspace's `tool/before` hooks, asked of the
 * workspace host itself (`workspace.tool_before`, the host started first when it is down): the kernel's copy of the
 * registry is empty while the host is down, so it cannot tell a workspace without hooks from one it cannot reach. A
 * hook that fails, or a host that cannot answer, denies the call: a broken guard never lets a call through. The host
 * applies both (`pi/features/approvals.ts`). For a declared tool whose `readOnly` is a function (DMN-1214), the
 * kernel asks the workspace host whether the call changes nothing (`workspace.tool_read_only`) unless the mode is
 * `yolo`, and says so in the decision.
 *
 * The mode is set with `rememberApprovalMode`, which the owners of `threads.create` and `threads.update`
 * (`approvalMode`) call, and read with `approvalMode` (`thread.session`'s `approvalMode`); every thread summary
 * carries it when it is not `yolo` (PRT-450), published again whenever it is set.
 */

import { decode } from "@omfp/core";
import type { ApprovalMode } from "@omfp/protocol";
import { type ApprovalDecision, approvalModeValue, DECIDE_METHOD, ToolDecision } from "../agent/approval.ts";
import { type Registry, type ToolCall, WorkspaceMethods } from "../contracts.ts";
import type { KernelContext } from "../kernel/context.ts";
import { Params } from "../kernel/errors.ts";
import type { ThreadRuntime } from "../kernel/threads.ts";
import { RpcFailure } from "../rpc.ts";

const MIGRATIONS = [`CREATE TABLE IF NOT EXISTS thread_approvals (thread_id TEXT PRIMARY KEY, mode TEXT NOT NULL)`];

/** Whether `value` is an approval mode. */
export function isApprovalMode(value: unknown): value is ApprovalMode {
  return decode.decodeOrUndefined(approvalModeValue, value) !== undefined;
}

// No cached user answer can outlive its host. No revision needs to survive a daemon restart.
const revisions = new WeakMap<ThreadRuntime, number>();

/** Stores the approval mode of a thread (`threads.create`, `threads.update`); a running host applies it at its next call. */
export function rememberApprovalMode(k: KernelContext, threadId: string, mode: ApprovalMode): void {
  const thread = k.threads.get(threadId);
  const changed = thread && grantedMode(k, thread) !== mode;
  k.store.db
    .query(
      "INSERT INTO thread_approvals (thread_id, mode) VALUES (?1, ?2) ON CONFLICT (thread_id) DO UPDATE SET mode = ?2",
    )
    .run(threadId, mode);
  // The summary shows it (PRT-450); a thread being created is published once it exists.
  if (thread) {
    if (changed) revisions.set(thread, (revisions.get(thread) ?? 0) + 1);
    k.threads.publish(threadId);
  }
}

/** Only an ordinary Pi thread may inherit the historical default from a missing row. */
export function grantedMode(k: KernelContext, thread: ThreadRuntime): ApprovalMode | undefined {
  const { harness, swarmId } = thread.row;
  if (harness) return harness.identity.access === "full" ? "yolo" : "always-ask";
  const row = k.store.db
    .query<{ mode: unknown }, [string]>("SELECT mode FROM thread_approvals WHERE thread_id = ?")
    .get(thread.id);
  if (!row && !swarmId) return "yolo";
  return decode.decodeOrUndefined(approvalModeValue, row?.mode);
}

/** Show the conservative mode until the owner sets a missing or invalid grant. */
export function approvalMode(k: KernelContext, threadId: string): ApprovalMode {
  return grantedMode(k, k.threads.require(threadId)) ?? "always-ask";
}

export function install(k: KernelContext): void {
  k.store.migrate("approvals", MIGRATIONS);
  // A thread's summary carries its mode unless it is the default (PRT-450).
  k.threads.extend((thread) => {
    const mode = approvalMode(k, thread.id);
    return mode === "yolo" ? {} : { approvalMode: mode };
  });
  for (const thread of k.threads.list()) {
    if (approvalMode(k, thread.id) !== "yolo") k.threads.publish(thread.id);
  }
  k.methods.define(DECIDE_METHOD, async (raw, call): Promise<ApprovalDecision> => {
    const params = new Params(DECIDE_METHOD, raw);
    const threadId = params.string("threadId");
    if (call.principal.kind !== "agent" || call.principal.threadId !== threadId) {
      throw new RpcFailure("unauthorized", `${DECIDE_METHOD} is for the thread's own host`);
    }
    const thread = k.threads.require(threadId);
    const mode = grantedMode(k, thread);
    if (!mode)
      return {
        mode: "always-ask",
        decision: "deny",
        reason: "this thread has no valid approval mode. Ask the owner to set one",
      };
    const { workspace, permit } = thread;
    const revision = revisions.get(thread);
    const policy = { mode, ...(revision !== undefined && { revision }) };
    const lost = {
      ...policy,
      decision: "deny",
      reason: "the turn or its permissions changed. Check the current thread before trying again",
    } as const;
    const current = () =>
      thread.authorized &&
      thread.permit === permit &&
      thread.workspace === workspace &&
      thread.hostState === "running" &&
      revisions.get(thread) === revision;
    if (!current()) return lost;
    const toolCall: ToolCall = { threadId, tool: params.string("tool"), args: params.raw("args") ?? null };
    // Capture the active registry after a cold start, immediately before sending the hook request.
    let registry: Registry | undefined;
    const guard = () => {
      registry ??= workspace.registry;
      if (!current() || registry !== workspace.registry) throw new RpcFailure("conflict", lost.reason);
    };
    try {
      const decision = ToolDecision(await workspace.callHost(WorkspaceMethods.toolBefore, toolCall, undefined, guard));
      guard();
      if (thread.row.swarmId && mode === "yolo" && typeof decision === "object") {
        permit?.requireInput?.();
        return { ...policy, decision: "deny", reason: "this action requires input from the run owner" };
      }
      if (decision === "deny") return { ...policy, decision, reason: "the workspace's tool/before hook refused it" };
      const perCall = workspace.registry.tools.some(
        (tool) => tool.name === toolCall.tool && tool.readOnly === "per-call",
      );
      // Only a mode that may ask needs to know; a function that cannot answer leaves the call to the mode.
      const readOnly =
        perCall &&
        mode !== "yolo" &&
        (await workspace.callHost(WorkspaceMethods.toolReadOnly, toolCall, undefined, guard).catch(() => false));
      guard();
      return readOnly === true ? { ...policy, decision, readOnly } : { ...policy, decision };
    } catch (error) {
      if (!current() || (registry && registry !== workspace.registry)) return lost;
      const failure =
        error instanceof decode.Invalid
          ? "invalid decision"
          : error instanceof RpcFailure && error.code === "hook_failed"
            ? "failed hook"
            : "workspace unavailable";
      k.log(`thread ${threadId}: tool/before denied a call (${failure}). Check the workspace hooks and host.`);
      return {
        ...policy,
        decision: "deny",
        reason: "the workspace could not approve this call. Check its tool/before hooks and try again",
      };
    }
  });
}
