/**
 * A workspace host for the kernel tests: it implements the workspace side of `contracts.ts` without cordis. At `init`
 * it announces two methods, `echo` (answers its call with the workspace and the params) and `fail` (answers
 * `conflict`); an eval answers its code back. It loads no init file: a user init file it was given is reported as
 * failed to load.
 */

import {
  type EvalParams,
  type EvalResult,
  type MethodCall,
  type Registry,
  type WorkspaceInit,
  WorkspaceMethods,
  WorkspaceNotices,
  type WorkspaceReady,
} from "../../src/contracts.ts";
import { RpcFailure } from "../../src/rpc.ts";
import { serveHost } from "../../src/supervisor.ts";

let workspaceId = "";

const endpoint = serveHost<WorkspaceInit>((endpoint, init): WorkspaceReady => {
  workspaceId = init.workspaceId;
  const registry: Registry = {
    methods: [
      { name: "echo", origin: "fake" },
      { name: "fail", origin: "fake" },
    ],
  };
  endpoint.notify(WorkspaceNotices.registry, registry);
  const errors = init.userInit === undefined ? [] : [{ file: init.userInit, message: "the fake loads no init files" }];
  return { loaded: [], errors };
});

endpoint.handle(WorkspaceMethods.call, (params) => {
  const call = params as MethodCall;
  if (call.method === "fail") throw new RpcFailure("conflict", "the fake refuses");
  return { workspaceId, method: call.method, params: call.params };
});

endpoint.handle(
  WorkspaceMethods.eval,
  (params): EvalResult => ({ output: `${workspaceId}: ${(params as EvalParams).code}` }),
);
