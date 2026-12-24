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

import type { ApprovalMode } from "@omfp/protocol";
import { type ToolCall, type ToolDecision, WorkspaceMethods } from "../contracts.ts";
import type { KernelContext } from "../kernel/context.ts";
import { Params } from "../kernel/errors.ts";
import { RpcFailure } from "../rpc.ts";

/** Thread host → kernel: `{ threadId, tool, args }` → `ApprovalDecision`. */
export const DECIDE_METHOD = "approvals.decide";

/** What the host applies to one tool call. */
export interface ApprovalDecision {
  mode: ApprovalMode;
  /** The workspace's hooks: run it, refuse it (`reason` says why), or ask the user this question first. */
  decision: ToolDecision;
  reason?: string;
  /** The call changes nothing by its declared tool's `readOnly` function (DMN-1214): it runs without asking. */
  readOnly?: true;
}

export const APPROVAL_MODES: readonly ApprovalMode[] = ["yolo", "write", "always-ask", "always-ask-cached"];

const MIGRATIONS = [`CREATE TABLE IF NOT EXISTS thread_approvals (thread_id TEXT PRIMARY KEY, mode TEXT NOT NULL)`];

/** Whether `value` is an approval mode. */
export function isApprovalMode(value: unknown): value is ApprovalMode {
  return typeof value === "string" && (APPROVAL_MODES as readonly string[]).includes(value);
}

/** Stores the approval mode of a thread (`threads.create`, `threads.update`); a running host applies it at its next call. */
export function rememberApprovalMode(k: KernelContext, threadId: string, mode: ApprovalMode): void {
  k.store.db
    .query(
      "INSERT INTO thread_approvals (thread_id, mode) VALUES (?1, ?2) ON CONFLICT (thread_id) DO UPDATE SET mode = ?2",
    )
    .run(threadId, mode);
  // The summary shows it (PRT-450); a thread being created is published once it exists.
  if (k.threads.get(threadId) !== undefined) k.threads.publish(threadId);
}

/** The approval mode of a thread: its stored one, else `yolo`. */
export function approvalMode(k: KernelContext, threadId: string): ApprovalMode {
  const native = k.threads.get(threadId)?.row.harness;
  if (native) return native.identity.access === "full" ? "yolo" : "always-ask";
  const row = k.store.db
    .query<{ mode: string }, [string]>("SELECT mode FROM thread_approvals WHERE thread_id = ?")
    .get(threadId);
  return isApprovalMode(row?.mode) ? row.mode : "yolo";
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
    const mode = approvalMode(k, threadId);
    if (!thread.authorized) return { mode, decision: "deny", reason: "the agent has no active turn" };
    const toolCall: ToolCall = { threadId, tool: params.string("tool"), args: params.raw("args") ?? null };
    try {
      const decision = (await k.workspaces.call(
        thread.workspace.id,
        WorkspaceMethods.toolBefore,
        toolCall,
      )) as ToolDecision;
      if (!thread.authorized) return { mode, decision: "deny", reason: "the agent lost its turn" };
      if (thread.row.swarmId && mode === "yolo" && typeof decision === "object") {
        thread.permit?.requireInput?.();
        return { mode, decision: "deny", reason: "this action requires input from the run owner" };
      }
      if (decision === "deny") return { mode, decision, reason: "the workspace's tool/before hook refused it" };
      const perCall = thread.workspace.registry.tools.some(
        (tool) => tool.name === toolCall.tool && tool.readOnly === "per-call",
      );
      // Only a mode that may ask needs to know; a function that cannot answer leaves the call to the mode.
      const readOnly =
        perCall &&
        mode !== "yolo" &&
        (await k.workspaces.call(thread.workspace.id, WorkspaceMethods.toolReadOnly, toolCall).catch(() => false));
      return readOnly === true ? { mode, decision, readOnly } : { mode, decision };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { mode, decision: "deny", reason: `the workspace's tool/before hooks could not decide: ${message}` };
    }
  });
}
