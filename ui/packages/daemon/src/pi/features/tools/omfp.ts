/**
 * The agent tools that act through the kernel: `omfp_call` (AGT-041, AGT-409, AGT-526), the thread's tool for protocol
 * calls (notices, opened files, titles, mounts, windows and checks included), and `omfp_thread_wait` (AGT-345), a
 * tool of its own because it blocks long and must end when its call is aborted. Each answers in text the model reads;
 * a failed call is the tool's error with the protocol's code.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { customizationRequest, customizationTools } from "../../../agent/customizations.ts";
import {
  ACTS_ON_OWN_WORKSPACE,
  CALL_TOOL,
  METHODS_URL,
  notForAgents,
  READS_OWN_THREAD,
  READS_OWN_WORKSPACE,
} from "../../../features/agents/catalog.ts";
import { AgentMethods, type ThreadWaitAnswer } from "../../../features/agents/contract.ts";
import type { ThreadHostContext } from "../../feature.ts";
import { callKernel, errorText, textResult } from "./common.ts";

/** The longest `timeoutSeconds` of `omfp_thread_wait` (AGT-345). */
const MAX_WAIT_SECONDS = 3600;

const CALL_DESCRIPTION =
  "Use this tool for protocol calls from a thread. Returns the result as JSON. " +
  "To filter or combine results, call it through `codemode` when available. " +
  "Use the `omfp call` CLI for shell scripts or to connect to another daemon.\n\n" +
  "Common methods: agents.notify { title, body }, agents.open_file, agents.set_title; " +
  "views.mount, views.mount_update, views.unmount; windows.list, windows.state, windows.run, " +
  "windows.check_widget, workspaces.check. " +
  "For workspace-scoped view and window calls and workspace checks, `workspaceId` defaults to this thread's workspace. " +
  `See ${METHODS_URL} for the catalogue and ${METHODS_URL}/<name> for params and result types. Guides: omfp://docs.`;

/** Registers the tools on the thread's inline extension. */
export function registerOmfpTools(pi: ExtensionAPI, host: ThreadHostContext): void {
  for (const tool of customizationTools)
    pi.registerTool<(typeof tool)["parameters"]>({
      ...tool,
      label: {
        palette_list: "List palette commands",
        palette_edit: "Edit workspace palette",
        overlay_inspect: "Inspect workspace changes",
        overlay_preview: "Preview workspace changes",
        overlay_edit: "Save workspace changes",
      }[tool.name],
      async execute(_id, args) {
        const { method, params } = customizationRequest(tool.name, args, host.init.workspaceId);
        const result = await callKernel(host, method, params);
        return textResult(JSON.stringify(result), { method });
      },
    });
  pi.registerTool({
    name: CALL_TOOL,
    label: "omfp call",
    description: CALL_DESCRIPTION,
    parameters: Type.Object({
      method: Type.String({ minLength: 1, description: "The method's name, e.g. `threads.list`." }),
      params: Type.Optional(
        Type.Record(Type.String(), Type.Unknown(), { description: "The method's params; default `{}`." }),
      ),
    }),
    async execute(_id, args) {
      const method = args.method.trim();
      const refused = notForAgents(method);
      if (refused !== undefined) throw new Error(refused);
      const params: Record<string, unknown> = { ...(args.params ?? {}) };
      if (READS_OWN_THREAD.includes(method)) params.threadId ??= host.init.threadId;
      if (READS_OWN_WORKSPACE.includes(method) || ACTS_ON_OWN_WORKSPACE.includes(method)) {
        params.workspaceId ??= host.init.workspaceId;
      }
      try {
        const result = await host.callKernel(method, params);
        return textResult(JSON.stringify(result ?? null, null, 2), { method });
      } catch (error) {
        let text = errorText(error);
        if (text.includes("threadId")) text += ` (your own thread is ${host.init.threadId})`;
        if (text.includes("workspaceId")) text += ` (your own workspace is ${host.init.workspaceId})`;
        throw new Error(`${text}; ${METHODS_URL} lists the methods and ${METHODS_URL}/${method} their params`);
      }
    },
  });

  pi.registerTool({
    name: "omfp_thread_wait",
    label: "Wait for thread",
    description:
      "Waits until another omfp thread is done, instead of polling it: until its last prompt (one still on its way " +
      "included) finished and its session settled (call it once thread.prompt answered, not in the same batch of " +
      "parallel tool calls). Answers JSON { threadId, status, lastAssistantText }; status is done, needs_attention " +
      "(it waits for an answer: see interaction.respond), stopped, failed or timeout.",
    parameters: Type.Object({
      threadId: Type.String({ minLength: 1, description: "The thread to wait for (not your own)." }),
      promptId: Type.Optional(
        Type.String({
          minLength: 1,
          description:
            "The promptId thread.prompt answered: the wait ends once that prompt's run ended, whatever the thread does after it.",
        }),
      ),
      timeoutSeconds: Type.Optional(
        Type.Integer({
          minimum: 1,
          maximum: MAX_WAIT_SECONDS,
          description: "Give up after this long (default 600); the answer's status is then timeout.",
        }),
      ),
    }),
    async execute(_id, args, signal) {
      if (signal?.aborted) throw new Error("The wait was cancelled");
      // The kernel's wait lasts until its timeout: an abort ends it there too, by its id.
      const waitId = crypto.randomUUID();
      const aborted = Promise.withResolvers<never>();
      const onAbort = () => {
        // Best effort: a kernel that cannot take it has no wait left to end.
        host.callKernel(AgentMethods.threadWaitCancel, { waitId }).catch(() => undefined);
        aborted.reject(new Error("The wait was cancelled"));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        const answer = await Promise.race([
          callKernel<ThreadWaitAnswer>(host, AgentMethods.threadWait, { ...args, waitId }),
          aborted.promise,
        ]);
        return textResult(JSON.stringify(answer, null, 2), answer);
      } finally {
        signal?.removeEventListener("abort", onAbort);
      }
    },
  });
}
