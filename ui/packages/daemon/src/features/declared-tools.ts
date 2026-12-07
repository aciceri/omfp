/**
 * Agent tools of init files and evals (`ctx.agents.tool`, DMN-1210..DMN-1213), kernel side: a thread's host reads the
 * tools of its workspace when its session starts (`tools.declared`) and runs a call through the kernel (`tools.run`),
 * which forwards it to the workspace host (`workspace.tool_run`) with a deadline long work stays below: a late run is
 * no stuck host, whose heartbeat fails anyway. The run's partial results come back as `tools.update` notices to the
 * thread's host; an aborted call is cancelled in the workspace host (`tools.cancel` → `workspace.tool_cancel`), and so
 * is every call of a thread whose host stopped (`thread.stop`, `threads.delete`, an archive, a crash): no tool runs on
 * for a thread nobody waits for. The three methods answer a thread's agent only, for its own thread. A running thread
 * whose workspace's tools changed since it started is restarted once it is idle (`threads/reload.ts`).
 */

import {
  type DeclaredReader,
  type DeclaredTool,
  type DeclaredUri,
  type ToolResult,
  type ToolRun,
  type ToolUpdate,
  WorkspaceMethods,
  WorkspaceNotices,
} from "../contracts.ts";
import type { CallContext, KernelContext } from "../kernel/context.ts";
import { Params } from "../kernel/errors.ts";
import type { ThreadRuntime } from "../kernel/threads.ts";
import type { WorkspaceRuntime } from "../kernel/workspaces.ts";
import { RpcFailure } from "../rpc.ts";
import { installReload } from "./threads/reload.ts";

/** Thread host → kernel: the methods of declared tools. */
export const DeclaredToolMethods = {
  /**
   * `{}` → `{ tools: DeclaredTool[], uris: DeclaredUri[], readers: DeclaredReader[] }`: the tools, URI schemes
   * (`ctx.agents.uri`) and file readers (`ctx.agents.reader`) the thread's workspace declares now.
   */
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
  /** The workspace whose host runs it (the thread's when it started). */
  workspace: WorkspaceRuntime;
}

export function install(k: KernelContext): void {
  const running = new Map<string, Running>();

  /** The calling agent's thread; `unauthorized` for any other caller. */
  const callerThread = (method: string, call: CallContext): ThreadRuntime => {
    if (call.principal.kind !== "agent")
      throw new RpcFailure("unauthorized", `\`${method}\` answers a thread's agent only`);
    return k.threads.require(call.principal.threadId);
  };

  k.methods.define(DeclaredToolMethods.declared, async (_raw, call): Promise<Declared> => {
    const { workspace } = callerThread(DeclaredToolMethods.declared, call);
    // A thread starting along with its workspace's host gets the tools once its init files loaded; a host that
    // cannot start declares none (its failure is logged by the host's `exited` hook).
    if (workspace.host.state === "starting") await workspace.host.start().catch(() => {});
    return declaredOf(workspace);
  });

  k.methods.define(DeclaredToolMethods.run, async (raw, call): Promise<ToolResult> => {
    const thread = callerThread(DeclaredToolMethods.run, call);
    const params = new Params(DeclaredToolMethods.run, raw);
    const toolCallId = params.string("toolCallId");
    const name = params.string("name");
    // Its host registers no tool outside the thread's list; a run of one is refused all the same (AGT-500).
    if (thread.row.tools !== null && !thread.row.tools.includes(name)) {
      throw new RpcFailure("unauthorized", `thread ${thread.id} has no tool \`${name}\` in its tools`);
    }
    const run: ToolRun = {
      runId: `${thread.id}/${toolCallId}`,
      name,
      threadId: thread.id,
      toolCallId,
      args: params.raw("args") ?? {},
    };
    const { workspace } = thread;
    running.set(run.runId, { thread, toolCallId, workspace });
    try {
      return (await workspace.callHost(WorkspaceMethods.toolRun, run, RUN_DEADLINE_MS)) as ToolResult;
    } finally {
      running.delete(run.runId);
    }
  });

  /** Cancels run `runId` in its workspace's host; one whose host went away ended with it. */
  const cancel = async (runId: string): Promise<void> => {
    const run = running.get(runId);
    if (run === undefined || run.workspace.host.state !== "running") return;
    await run.workspace.callHost(WorkspaceMethods.toolCancel, { runId });
  };

  k.methods.define(DeclaredToolMethods.cancel, async (raw, call): Promise<null> => {
    const thread = callerThread(DeclaredToolMethods.cancel, call);
    await cancel(`${thread.id}/${new Params(DeclaredToolMethods.cancel, raw).string("toolCallId")}`);
    return null;
  });

  // A thread's host that stopped or failed cannot cancel its calls itself: they are cancelled for it.
  k.threads.onEvent((thread, event) => {
    if (event.kind !== "process" || (event.state.state !== "stopped" && event.state.state !== "failed")) return;
    for (const [runId, run] of running) {
      if (run.thread !== thread) continue;
      cancel(runId).catch((error: unknown) => {
        k.log(`thread ${thread.id}: cannot cancel its tool call ${run.toolCallId}: ${String(error)}`);
      });
    }
  });

  k.workspaces.onNotice((_workspace, name, payload) => {
    if (name !== WorkspaceNotices.toolUpdate) return;
    const { runId, partial } = payload as ToolUpdate;
    const run = running.get(runId);
    if (run === undefined) return;
    run.thread.notify(TOOL_UPDATE_NOTICE, { toolCallId: run.toolCallId, partial } satisfies ToolUpdateNotice);
  });

  installReload(k, "agent tools", async (workspace) => JSON.stringify(declaredOf(workspace)));
}

/** What `tools.declared` answers. */
export interface Declared {
  tools: DeclaredTool[];
  uris: DeclaredUri[];
  readers: DeclaredReader[];
}

/** The workspace's declared tools, URI schemes and file readers, without their origins. */
function declaredOf(workspace: WorkspaceRuntime): Declared {
  return {
    tools: workspace.registry.tools.map(({ origin: _, ...tool }) => tool),
    uris: workspace.registry.uris.map(({ origin: _, ...uri }) => uri),
    readers: workspace.registry.readers.map(({ origin: _, ...reader }) => reader),
  };
}
