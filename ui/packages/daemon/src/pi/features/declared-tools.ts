/**
 * Agent tools of init files and evals (`ctx.agents.tool`, DMN-1210..DMN-1213, AGT-415), thread host side: when the
 * session starts, the host reads its workspace's tools from the kernel (`tools.declared`) and registers one pi tool
 * per entry, whose calls run in the workspace host through the kernel (`tools.run`). The run's partial results
 * (`tools.update` notices) are the call's updates; an aborted call is cancelled there (`tools.cancel`). A child
 * thread whose agent kind lists its tools gets only the listed ones active. Tools declared later reach a running
 * thread when its session starts again: the kernel restarts it once it is idle. The approvals feature reads which
 * of them change nothing (`readOnlyTool`).
 */

import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import type { TSchema } from "typebox";
import type { ToolResult } from "../../contracts.ts";
import {
  type Declared,
  DeclaredToolMethods,
  TOOL_UPDATE_NOTICE,
  type ToolUpdateNotice,
} from "../../features/declared-tools.ts";
import type { ThreadFeature, ThreadHostContext } from "../feature.ts";

/** How long a session's start waits for the kernel's `tools.declared`. */
const DECLARED_WAIT_MS = 2_000;

/** The read-only declared tools of each host's session. */
const readOnly = new WeakMap<ThreadHostContext, Set<string>>();

/** Whether `tool` is a declared tool of the host's session that changes nothing (`readOnly: true`). */
export function readOnlyTool(host: ThreadHostContext, tool: string): boolean {
  return readOnly.get(host)?.has(tool) === true;
}

/** None declared. */
const NONE: Declared = { tools: [], uris: [], readers: [] };

/**
 * The tools, URI schemes and file readers the thread's workspace declares (`tools.declared`); none when the kernel
 * does not answer in time.
 */
export async function declaredOfWorkspace(host: ThreadHostContext): Promise<Declared> {
  const { promise: late, resolve } = Promise.withResolvers<undefined>();
  const timer = setTimeout(() => resolve(undefined), DECLARED_WAIT_MS);
  try {
    const answer = (await Promise.race([host.callKernel(DeclaredToolMethods.declared, {}), late])) as
      | Declared
      | undefined;
    // An older answer (a test's kernel) may lack `uris` or `readers`.
    return { ...NONE, ...answer };
  } catch {
    // A kernel without the method (a test's) declares nothing.
    return NONE;
  } finally {
    clearTimeout(timer);
  }
}

export const declaredToolsFeature: ThreadFeature = {
  name: "declared-tools",
  extension(pi, host) {
    const readOnlyTools = new Set<string>();
    readOnly.set(host, readOnlyTools);
    const updates = new Map<string, (partial: ToolResult) => void>();
    host.endpoint.onNotice(TOOL_UPDATE_NOTICE, (payload) => {
      const { toolCallId, partial } = payload as ToolUpdateNotice;
      updates.get(toolCallId)?.(partial);
    });
    const listed = host.init.agent?.tools ?? null;
    pi.on("session_start", async () => {
      for (const tool of (await declaredOfWorkspace(host)).tools) {
        // A per-call answer comes with the kernel's approval decision.
        if (tool.readOnly === true) readOnlyTools.add(tool.name);
        pi.registerTool({
          name: tool.name,
          label: tool.label,
          description: tool.description,
          parameters: tool.parameters as TSchema,
          defaultActive: listed === null || listed.includes(tool.name),
          async execute(toolCallId, args, signal, onUpdate) {
            if (onUpdate !== undefined) {
              updates.set(toolCallId, (partial) => onUpdate({ details: undefined, ...partial }));
            }
            const cancel = () => {
              // Best effort: a kernel that cannot take it has no run left to cancel.
              host.callKernel(DeclaredToolMethods.cancel, { toolCallId }).catch(() => {});
            };
            signal?.addEventListener("abort", cancel, { once: true });
            try {
              const result = (await host.callKernel(DeclaredToolMethods.run, {
                toolCallId,
                name: tool.name,
                args,
              })) as ToolResult;
              return { details: undefined, ...result } satisfies AgentToolResult<unknown>;
            } finally {
              signal?.removeEventListener("abort", cancel);
              updates.delete(toolCallId);
            }
          },
        });
      }
    });
  },
};
