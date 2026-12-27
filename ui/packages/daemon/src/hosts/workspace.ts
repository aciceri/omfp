/**
 * The workspace host (#396): one supervised worker per workspace. Its `init` builds the cordis root context with the
 * workspace services (`workspace/services.ts`), loads the user's init file and then the workspace's `.omfp/init.ts`
 * (`workspace/init-files.ts`, through `workspace/loader.ts`), sends the first `workspace.registry` notice and answers
 * `WorkspaceReady`. It then answers `workspace.call` (a method the init files or evals defined), `workspace.eval`
 * (`workspace/eval.ts`), `workspace.reload` (the init files again, evals kept), `workspace.tool_before`, the job
 * runs (`workspace/runs.ts`), the agent tools' runs (`workspace/tools.ts`) and the reads of the declared URI schemes
 * and file readers (`workspace/uris.ts`). The kernel's `host.agent_call` notices reach its plugins as `agent/call`
 * events, its `host.lifecycle` notices as `window/closed` and `thread/stopped`, `workspace.stopping` as
 * `daemon/stopping`, and its `host.thread_event` notices the listeners of `ctx.threads.follow`. A restart (heartbeat
 * or deadline) starts from scratch: the init files load again, evals are gone.
 */

import { join } from "node:path";
import { Context } from "cordis";
import {
  type AgentCall,
  type EvalParams,
  type FileRead,
  type HostLifecycle,
  HostNotices,
  type JobRun,
  type JobStop,
  type MethodCall,
  type ReadCancel,
  type SearchProviderRun,
  type ThreadEventOf,
  type ToolCall,
  type ToolCancel,
  type ToolRun,
  type UriRead,
  type WorkspaceInit,
  WorkspaceMethods,
  WorkspaceNotices,
  type WorkspaceReady,
} from "../contracts.ts";
import { RpcFailure } from "../rpc.ts";
import { serveHost } from "../supervisor.ts";
import { DEFAULT_EVAL_TIMEOUT_MS, Evaluator } from "../workspace/eval.ts";
import { InitFiles } from "../workspace/init-files.ts";
import { Loader } from "../workspace/loader.ts";
import { Declarations, Origins } from "../workspace/registry.ts";
import { decideTool, JobRuns } from "../workspace/runs.ts";
import { SearchProviderRuns } from "../workspace/search-providers.ts";
import { emitAgentCall, emitLifecycle, emitStopping, provideServices } from "../workspace/services.ts";
import { StagedPlugins } from "../workspace/staged.ts";
import { readOnlyCall, ToolRuns } from "../workspace/tools.ts";
import { DeclaredReads } from "../workspace/uris.ts";
import { registerVcsHost } from "../workspace/vcs-host.ts";

serveHost<WorkspaceInit>(async (endpoint, init): Promise<WorkspaceReady> => {
  const declarations = new Declarations((registry) => endpoint.notify(WorkspaceNotices.registry, registry));
  const origins = new Origins(init.path);
  const root = new Context();
  const threads = provideServices(
    root,
    { declarations, origins },
    {
      workspace: { workspaceId: init.workspaceId, path: init.path },
      kernel: (method, params) => endpoint.call(method, params),
      auth: false,
      models: init.models !== false,
      // The user host applies the user's daemon-wide settings; in a workspace, only its file may declare them.
      daemonWide: (origin) => origin === init.userInit,
      pluginsDir: init.pluginsDir,
    },
  );
  endpoint.onNotice(HostNotices.agentCall, (payload) => emitAgentCall(root, payload as AgentCall));
  endpoint.onNotice(HostNotices.lifecycle, (payload) => emitLifecycle(root, payload as HostLifecycle));
  endpoint.onNotice(HostNotices.threadEvent, (payload) => threads.deliver(payload as ThreadEventOf));
  const evaluator = new Evaluator(root, origins, init.evalTimeoutMs ?? DEFAULT_EVAL_TIMEOUT_MS, init.path);
  const staged = new StagedPlugins(
    root,
    origins,
    init.path,
    declarations,
    (code, origin, ctx) => evaluator.stage(code, origin, ctx),
    init.webDir,
  );
  endpoint.handle(WorkspaceMethods.prepare, (raw) => staged.prepare(raw));
  endpoint.handle(WorkspaceMethods.activate, (raw) => staged.activate(typeof raw === "string" ? raw : ""));
  endpoint.handle(WorkspaceMethods.discard, (raw) => staged.discard(typeof raw === "string" ? raw : ""));
  const runs = new JobRuns(
    declarations,
    (output) => endpoint.notify(WorkspaceNotices.jobOutput, output),
    (ended) => endpoint.notify(WorkspaceNotices.jobEnded, ended),
  );
  const tools = new ToolRuns(declarations, (update) => endpoint.notify(WorkspaceNotices.toolUpdate, update));
  const reads = new DeclaredReads(declarations);
  const searches = new SearchProviderRuns(declarations);
  registerVcsHost(endpoint, declarations, init.path);
  const files = [...(init.userInit === undefined ? [] : [init.userInit]), join(init.path, ".omfp", "init.ts")];
  const initFiles = new InitFiles(root, origins, new Loader(init.cacheDir), declarations, files);

  endpoint.handle(WorkspaceMethods.call, (params) => {
    const { method, params: args, caller } = params as MethodCall;
    const handler = declarations.method(method);
    if (!handler) throw new RpcFailure("not_found", `no method ${method}`);
    return handler(args, caller);
  });
  endpoint.handle(WorkspaceMethods.eval, (params) =>
    evaluator.run(params as EvalParams, () => declarations.activation),
  );
  endpoint.handle(WorkspaceMethods.reload, () => initFiles.load());
  endpoint.handle(WorkspaceMethods.toolBefore, (params) => decideTool(declarations, params as ToolCall));
  endpoint.handle(WorkspaceMethods.jobRun, (params) => runs.start(params as JobRun));
  endpoint.handle(WorkspaceMethods.jobStop, (params) => runs.stop((params as JobStop).runId));
  endpoint.handle(WorkspaceMethods.toolCatalog, () => ({
    activation: declarations.activation,
    tools: declarations.tools.sorted().map(([, entry]) => entry.value.declared),
  }));
  endpoint.handle(WorkspaceMethods.toolRun, (params) => tools.run(params as ToolRun));
  endpoint.handle(WorkspaceMethods.toolCancel, (params) => tools.cancel(params as ToolCancel));
  endpoint.handle(WorkspaceMethods.toolReadOnly, (params) => readOnlyCall(declarations, params as ToolCall));
  endpoint.handle(WorkspaceMethods.uriRead, (params) => reads.uri(params as UriRead));
  endpoint.handle(WorkspaceMethods.fileRead, (params) => reads.file(params as FileRead));
  endpoint.handle(WorkspaceMethods.readCancel, (params) => reads.cancel(params as ReadCancel));
  endpoint.handle(WorkspaceMethods.searchRun, (params) => searches.run(params as SearchProviderRun));
  endpoint.handle(WorkspaceMethods.searchCancel, (params) => searches.cancel((params as { runId: string }).runId));
  endpoint.handle(WorkspaceMethods.stopping, () => emitStopping(root));

  return initFiles.load();
});
