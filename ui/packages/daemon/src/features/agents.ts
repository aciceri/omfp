/**
 * Agents (#396): the kernel side of what a thread's agent gets inside omfp. The protocol methods `notify.send`
 * (PRT-240) and `workspaces.check` (AGT-342, AGT-485, `agents/check.ts`, any principal); the protocol methods only a thread's
 * agent may call, through `omfp_call` (PRT-452): `agents.set_title`, `agents.notify` and `agents.open_file`
 * (`agents/notify.ts`); and the kernel's methods for the thread hosts' plumbing (`agents/contract.ts`, PRT-451): the
 * `omfp://` resources (`agents/uris.ts`: docs, the method catalogue, the built-in widgets) and the `thread://`
 * transcripts (`agents/thread-uri.ts`), what the conventions say about the thread's workspace (`agents.context`: its
 * folder and the `AGENTS.md` files its registry's `ctx.agents.context` asks for, none beyond the workspace folder's
 * own by default) and the body of `omfp_thread_wait` (`agents/wait.ts`). Any other principal calling an agents' method gets `unauthorized`. The
 * tools themselves live in the thread host (`pi/features/tools.ts`).
 */

import type { CallContext, KernelContext } from "../kernel/context.ts";
import { Params } from "../kernel/errors.ts";
import { RpcFailure } from "../rpc.ts";
import { checkWorkspace } from "./agents/check.ts";
import {
  type AgentContext,
  AgentMethods,
  JOB_SCHEME,
  type ReadFile,
  type ReadUri,
  THREAD_SCHEME,
} from "./agents/contract.ts";
import { DeclaredReads, schemeOf } from "./agents/declared-uris.ts";
import { agentNotify, agentOpenFile, notifySend } from "./agents/notify.ts";
import { readThread } from "./agents/thread-uri.ts";
import { readUri } from "./agents/uris.ts";
import { SettledTimes, threadWait, WaitCancels } from "./agents/wait.ts";
import { readJob } from "./jobs/job-uri.ts";

/** Longest title `agents.set_title` accepts, in characters (DMN-1024). */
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

  const declaredReads = new DeclaredReads(k);
  k.methods.define(AgentMethods.read, async (raw, call) => {
    const caller = agent(call, AgentMethods.read);
    const { uri, toolCallId } = raw as ReadUri;
    if (uri.startsWith(THREAD_SCHEME)) return readThread(k, caller, uri.slice(THREAD_SCHEME.length));
    if (uri.startsWith(JOB_SCHEME)) return readJob(k, caller, uri.slice(JOB_SCHEME.length));
    if (schemeOf(uri) !== "omfp") {
      const declared = await declaredReads.read(caller, uri, toolCallId);
      if (declared !== undefined) return declared;
    }
    return readUri(uri, { defined: (method) => k.methods.has(method), webDir: k.options.webDir });
  });
  k.methods.define(AgentMethods.readCancel, async (raw, call) => {
    const caller = agent(call, AgentMethods.readCancel);
    await declaredReads.cancel(caller, new Params(AgentMethods.readCancel, raw).string("toolCallId"));
    return {};
  });
  k.methods.define(AgentMethods.readFile, (raw, call) => {
    const caller = agent(call, AgentMethods.readFile);
    const params = new Params(AgentMethods.readFile, raw);
    const selector = params.optionalString("selector");
    const toolCallId = params.optionalString("toolCallId");
    const number = (key: string): number | undefined => {
      const value = params.raw(key);
      if (value === undefined || value === null) return undefined;
      if (typeof value !== "number") throw params.invalid(`\`${key}\` must be a number`);
      return value;
    };
    const offset = number("offset");
    const limit = number("limit");
    const file: ReadFile = {
      reader: params.string("reader"),
      path: params.string("path"),
      ...(selector === undefined ? {} : { selector }),
      ...(offset === undefined ? {} : { offset }),
      ...(limit === undefined ? {} : { limit }),
      ...(toolCallId === undefined ? {} : { toolCallId }),
    };
    return declaredReads.readFile(caller, file);
  });

  k.methods.define(AgentMethods.context, (_raw, call): AgentContext => {
    const thread = k.threads.require(agent(call, AgentMethods.context));
    const workspace = thread.workspace;
    const declared = workspace.registry.agents;
    const files = declared?.agentsFiles ?? "self";
    return {
      threadId: thread.id,
      workspace: { id: workspace.id, name: workspace.name, path: workspace.path },
      agentsDirs: files === "top-level" ? workspace.folders.map((folder) => folder.path) : [],
      agentsFiles: Array.isArray(files) ? files : [],
      ...(declared?.prompt === undefined ? {} : { prompt: declared.prompt }),
    };
  });

  k.methods.define("agents.set_title", (raw, call) => {
    const threadId = agent(call, "agents.set_title");
    const params = new Params("agents.set_title", raw);
    const title = params.string("title").trim();
    if (title === "") throw params.invalid("`title` must be a non-empty string");
    if ([...title].length > MAX_TITLE_CHARS)
      throw params.invalid(`\`title\` must be at most ${MAX_TITLE_CHARS} characters`);
    k.threads.update(threadId, { title, titleSource: "set" });
    return {};
  });

  k.methods.define("agents.notify", (raw, call) => agentNotify(k, agent(call, "agents.notify"), raw));
  k.methods.define("agents.open_file", (raw, call) => agentOpenFile(k, agent(call, "agents.open_file"), raw));
  k.methods.define(AgentMethods.threadWait, (raw, call) =>
    threadWait(k, settled, cancels, agent(call, AgentMethods.threadWait), raw),
  );
  k.methods.define(AgentMethods.threadWaitCancel, (raw, call) => {
    const caller = agent(call, AgentMethods.threadWaitCancel);
    cancels.cancel(caller, new Params("agents.thread_wait_cancel", raw).string("waitId"));
    return {};
  });

  k.methods.define("workspaces.check", (raw, call) => {
    const workspace = k.workspaces.require(new Params("workspaces.check", raw).string("workspaceId"));
    return checkWorkspace(k, workspace, call).then((text) => ({ text }));
  });
}
