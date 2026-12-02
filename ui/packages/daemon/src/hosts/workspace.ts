/**
 * The workspace host (#396): one supervised worker per workspace. Its `init` builds the cordis root context with the
 * workspace services (`workspace/api.ts`), loads the user's init file and then the workspace's `.omfp/init.ts`
 * (`workspace/init-files.ts`), watches both for changes, sends the first `workspace.registry` notice and answers
 * `WorkspaceReady`. It then answers `workspace.call` (a method the init files or evals defined) and `workspace.eval`
 * (`workspace/eval.ts`). A restart (heartbeat or deadline) starts from scratch: the init files load again, evals are
 * gone.
 */

import { join } from "node:path";
import { Context } from "cordis";
import {
  type EvalParams,
  type MethodCall,
  type WorkspaceInit,
  WorkspaceMethods,
  WorkspaceNotices,
  type WorkspaceReady,
} from "../contracts.ts";
import { RpcFailure } from "../rpc.ts";
import { serveHost } from "../supervisor.ts";
import { MethodsService, OmfpService } from "../workspace/api.ts";
import { DEFAULT_EVAL_TIMEOUT_MS, Evaluator } from "../workspace/eval.ts";
import { InitFiles } from "../workspace/init-files.ts";
import { MethodTable, Origins } from "../workspace/registry.ts";

serveHost<WorkspaceInit>(async (endpoint, init): Promise<WorkspaceReady> => {
  const table = new MethodTable((registry) => endpoint.notify(WorkspaceNotices.registry, registry));
  const origins = new Origins();
  const root = new Context();
  new MethodsService(root, table, origins);
  new OmfpService(root, init.workspaceId, init.path);
  const evaluator = new Evaluator(root, origins, init.evalTimeoutMs ?? DEFAULT_EVAL_TIMEOUT_MS);
  endpoint.handle(WorkspaceMethods.call, (params) => {
    const { method, params: args } = params as MethodCall;
    const handler = table.find(method);
    if (!handler) throw new RpcFailure("not_found", `no method ${method}`);
    return handler(args);
  });
  endpoint.handle(WorkspaceMethods.eval, (params) => evaluator.run(params as EvalParams));

  const files = [...(init.userInit === undefined ? [] : [init.userInit]), join(init.path, ".omfp", "init.ts")];
  const initFiles = new InitFiles(root, origins, files);
  const ready = await initFiles.start();
  initFiles.watch();
  table.publish();
  return ready;
});
