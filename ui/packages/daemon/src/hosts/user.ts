/**
 * The user host (DMN-1272): one supervised worker per daemon running the workspace host's machinery without a
 * workspace. Its `init` loads the user's init file alone (`workspace/init-files.ts`), sends the first
 * `workspace.registry` notice and answers `WorkspaceReady`; `workspace.reload` loads it again. The kernel reads its
 * daemon-wide declarations (`ctx.settings`, `ctx.keys.bind`), so they apply before any workspace exists, and windows
 * call its methods through `user.call` (`workspace.call` here): daemon-wide code like the flavor's live voice runs
 * here. There is no `ctx.omfp`: a plugin that injects it waits, without error, and loads in workspaces only; there is
 * `ctx.auth`, so a plugin that injects it loads here only. `ctx.call` runs with the user as principal. No eval, job or
 * tool hook runs here; the workspace hosts load the same file for those. Its plugins hear every agent's calls
 * (`agent/call`), every window closing and thread stopping, the daemon stopping (`workspace.stopping`), and keep
 * their data under `<dataDir>/plugins` (`ctx.dataDir`).
 */

import { dirname } from "node:path";
import { Context } from "cordis";
import {
  type AgentCall,
  type HostLifecycle,
  HostNotices,
  type MethodCall,
  type ThreadEventOf,
  type UserInit,
  WorkspaceMethods,
  WorkspaceNotices,
  type WorkspaceReady,
} from "../contracts.ts";
import { RpcFailure } from "../rpc.ts";
import { serveHost } from "../supervisor.ts";
import { InitFiles } from "../workspace/init-files.ts";
import { Loader } from "../workspace/loader.ts";
import { Declarations, Origins } from "../workspace/registry.ts";
import { emitAgentCall, emitLifecycle, emitStopping, provideServices } from "../workspace/services.ts";
import { registerVcsHost } from "../workspace/vcs-host.ts";

serveHost<UserInit>(async (endpoint, init): Promise<WorkspaceReady> => {
  const declarations = new Declarations(
    (registry) => endpoint.notify(WorkspaceNotices.registry, registry),
    (peers) => endpoint.notify(WorkspaceNotices.peers, peers),
  );
  const origins = new Origins(dirname(init.userInit));
  const root = new Context();
  const threads = provideServices(
    root,
    { declarations, origins },
    {
      kernel: (method, params) => endpoint.call(method, params),
      auth: { agentDir: init.agentDir },
      daemonWide: () => true,
      pluginsDir: init.pluginsDir,
    },
  );
  endpoint.onNotice(HostNotices.agentCall, (payload) => emitAgentCall(root, payload as AgentCall));
  endpoint.onNotice(HostNotices.lifecycle, (payload) => emitLifecycle(root, payload as HostLifecycle));
  endpoint.onNotice(HostNotices.threadEvent, (payload) => threads.deliver(payload as ThreadEventOf));
  const initFiles = new InitFiles(root, origins, new Loader(init.cacheDir), declarations, [init.userInit], false);
  registerVcsHost(endpoint, declarations);
  endpoint.handle(WorkspaceMethods.call, (params) => {
    const { method, params: args, caller } = params as MethodCall;
    const handler = declarations.method(method);
    if (!handler) throw new RpcFailure("not_found", `no method ${method}`);
    return handler(args, caller);
  });
  endpoint.handle(WorkspaceMethods.reload, () => initFiles.load());
  endpoint.handle(WorkspaceMethods.stopping, () => emitStopping(root));
  return initFiles.load();
});
