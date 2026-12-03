/**
 * Agents (#396): the kernel side of what a thread's agent gets inside omfp. The protocol method `notify.send`
 * (PRT-240), and the methods only agents call (`agents/contract.ts`, through their thread host's `kernel.call`; any
 * other principal is refused): the `omfp://` resources (`agents/uris.ts`: docs, the method catalogue, the built-in
 * widgets), what the conventions say about the thread's workspace (`agents.context`: its folder and the `AGENTS.md`
 * files its registry's `ctx.agents.context` asks for, `top-level` by default), and the bodies of `set_thread_title`,
 * `omfp_notify`, `omfp_open_file` (`agents/notify.ts`), `omfp_thread_wait` (`agents/wait.ts`) and
 * `omfp_workspace_check` (`agents/check.ts`). The tools themselves live in the thread host (`pi/features/tools.ts`).
 */

import type { CallContext, KernelContext } from "../kernel/context.ts";
import { Params } from "../kernel/errors.ts";
import { RpcFailure } from "../rpc.ts";
import { checkWorkspace } from "./agents/check.ts";
import { type AgentContext, AgentMethods, type ReadUri } from "./agents/contract.ts";
import { agentNotify, agentOpenFile, notifySend } from "./agents/notify.ts";
import { readUri } from "./agents/uris.ts";
import { SettledTimes, threadWait, WaitCancels } from "./agents/wait.ts";

/** Longest title `set_thread_title` accepts, in characters (DMN-060). */
export const MAX_TITLE_CHARS = 200;

export function install(k: KernelContext): void {
  const settled = new SettledTimes(k);
  const cancels = new WaitCancels();
  /** The calling agent's thread; `unauthorized` for anyone else. */
  const agent = (call: CallContext, method: string): string => {
    if (call.principal.kind !== "agent") throw new RpcFailure("unauthorized", `${method} is for a thread's agent`);
    return call.principal.threadId;
  };

  k.methods.define("notify.send", (params) => notifySend(k, params));

  k.methods.define(AgentMethods.read, (raw, call) => {
    agent(call, AgentMethods.read);
    const { uri } = raw as ReadUri;
    return readUri(uri, { defined: (method) => k.methods.has(method), webDir: k.options.webDir });
  });

  k.methods.define(AgentMethods.context, (_raw, call): AgentContext => {
    const thread = k.threads.require(agent(call, AgentMethods.context));
    const workspace = thread.workspace;
    const declared = workspace.registry.agents;
    const files = declared?.agentsFiles ?? "top-level";
    return {
      threadId: thread.id,
      workspace: { id: workspace.id, name: workspace.name, path: workspace.path },
      agentsDirs: files === "top-level" ? workspace.folders.map((folder) => folder.path) : [],
      agentsFiles: Array.isArray(files) ? files : [],
      ...(declared?.prompt === undefined ? {} : { prompt: declared.prompt }),
    };
  });

  k.methods.define(AgentMethods.setTitle, (raw, call) => {
    const threadId = agent(call, AgentMethods.setTitle);
    const params = new Params("set_thread_title", raw);
    const title = params.string("title").trim();
    if (title === "") throw params.invalid("`title` must be a non-empty string");
    if ([...title].length > MAX_TITLE_CHARS)
      throw params.invalid(`\`title\` must be at most ${MAX_TITLE_CHARS} characters`);
    k.threads.update(threadId, { title, titleSource: "set" });
    return {};
  });

  k.methods.define(AgentMethods.notify, (raw, call) => agentNotify(k, agent(call, AgentMethods.notify), raw));
  k.methods.define(AgentMethods.openFile, (raw, call) => agentOpenFile(k, agent(call, AgentMethods.openFile), raw));
  k.methods.define(AgentMethods.threadWait, (raw, call) =>
    threadWait(k, settled, cancels, agent(call, AgentMethods.threadWait), raw),
  );
  k.methods.define(AgentMethods.threadWaitCancel, (raw, call) => {
    const caller = agent(call, AgentMethods.threadWaitCancel);
    cancels.cancel(caller, new Params("agents.thread_wait_cancel", raw).string("waitId"));
    return {};
  });

  k.methods.define(AgentMethods.workspaceCheck, (raw, call) => {
    const thread = k.threads.require(agent(call, AgentMethods.workspaceCheck));
    const workspaceId = new Params("omfp_workspace_check", raw ?? {}).optionalString("workspaceId");
    const workspace = workspaceId === undefined ? thread.workspace : k.workspaces.require(workspaceId);
    return checkWorkspace(k, workspace, call).then((text) => ({ text }));
  });
}
