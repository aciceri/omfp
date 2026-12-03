/**
 * Agent tools of init files and evals (`ctx.agents.tool`, DMN-1210..DMN-1213), kernel side: a thread's host reads the
 * tools of its workspace when its session starts (`tools.declared`) and runs a call through the kernel (`tools.run`),
 * which forwards it to the workspace host (`workspace.tool_run`) with a deadline long work stays below: a late run is
 * no stuck host, whose heartbeat fails anyway. The run's partial results come back as `tools.update` notices to the
 * thread's host; an aborted call is cancelled in the workspace host (`tools.cancel` → `workspace.tool_cancel`). The
 * three methods answer a thread's agent only, for its own thread. A running thread whose workspace's tools changed
 * since it started is restarted once it is idle (`mcp/reload.ts`).
 */

import {
  type DeclaredTool,
  type ToolResult,
  type ToolRun,
  type ToolUpdate,
  WorkspaceMethods,
  WorkspaceNotices,
} from "../contracts.ts";
import type { CallContext, KernelContext } from "../kernel/context.ts";
import { Params } from "../kernel/errors.ts";
import type { ThreadRuntime } from "../kernel/threads.ts";
import { RpcFailure } from "../rpc.ts";
import { installReload } from "./mcp/reload.ts";

/** Thread host → kernel: the methods of declared tools. */
export const DeclaredToolMethods = {
  /** `{}` → `{ tools: DeclaredTool[] }`: the tools the thread's workspace declares now. */
  declared: "tools.declared",
  /** `{ toolCallId, name, args }` → `ToolResult`: runs the call in the workspace host. */
  run: "tools.run",
  /** `{ toolCallId }` → `null`: cancels the running call. */
  cancel: "tools.cancel",
} as const;

/** Kernel → thread host: `ToolUpdateNotice`, a partial result of a running call. */
export const TOOL_UPDATE_NOTICE = "tools.update";

/** Payload of `tools.update`. */
export interface ToolUpdateNotice {
  toolCallId: string;
  partial: ToolResult;
}

/** The deadline of one run in the workspace host. */
const RUN_DEADLINE_MS = 60 * 60_000;

/** A call running in a workspace host, by run id. */
interface Running {
  thread: ThreadRuntime;
  toolCallId: string;
}

export function install(k: KernelContext): void {
  const running = new Map<string, Running>();

  /** The calling agent's thread; `unauthorized` for any other caller. */
  const callerThread = (method: string, call: CallContext): ThreadRuntime => {
    if (call.principal.kind !== "agent")
      throw new RpcFailure("unauthorized", `\`${method}\` answers a thread's agent only`);
    return k.threads.require(call.principal.threadId);
  };

  k.methods.define(DeclaredToolMethods.declared, async (_raw, call): Promise<{ tools: DeclaredTool[] }> => {
    const { workspace } = callerThread(DeclaredToolMethods.declared, call);
    // A thread starting along with its workspace's host gets the tools once its init files loaded; a host that
    // cannot start declares none.
    if (workspace.host.state === "starting") await workspace.host.start().catch(() => {});
    return { tools: workspace.registry.tools.map(({ origin: _, ...tool }) => tool) };
  });

  k.methods.define(DeclaredToolMethods.run, async (raw, call): Promise<ToolResult> => {
    const thread = callerThread(DeclaredToolMethods.run, call);
    const params = new Params(DeclaredToolMethods.run, raw);
    const toolCallId = params.string("toolCallId");
    const run: ToolRun = {
      runId: `${thread.id}/${toolCallId}`,
      name: params.string("name"),
      threadId: thread.id,
      toolCallId,
      args: params.raw("args") ?? {},
    };
    running.set(run.runId, { thread, toolCallId });
    try {
      return (await thread.workspace.callHost(WorkspaceMethods.toolRun, run, RUN_DEADLINE_MS)) as ToolResult;
    } finally {
      running.delete(run.runId);
    }
  });

  k.methods.define(DeclaredToolMethods.cancel, async (raw, call): Promise<null> => {
    const thread = callerThread(DeclaredToolMethods.cancel, call);
    const runId = `${thread.id}/${new Params(DeclaredToolMethods.cancel, raw).string("toolCallId")}`;
    if (running.has(runId)) await thread.workspace.callHost(WorkspaceMethods.toolCancel, { runId });
    return null;
  });

  k.workspaces.onNotice((_workspace, name, payload) => {
    if (name !== WorkspaceNotices.toolUpdate) return;
    const { runId, partial } = payload as ToolUpdate;
    const run = running.get(runId);
    if (run === undefined) return;
    run.thread.notify(TOOL_UPDATE_NOTICE, { toolCallId: run.toolCallId, partial } satisfies ToolUpdateNotice);
  });

  installReload(k, "agent tools", async (workspace) =>
    JSON.stringify(workspace.registry.tools.map(({ origin: _, ...tool }) => tool)),
  );
}
