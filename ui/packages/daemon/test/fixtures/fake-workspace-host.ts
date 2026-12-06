/**
 * A workspace host for the kernel tests: it implements the workspace side of `contracts.ts` without cordis. At `init`
 * it announces three methods: `echo` (answers its call with the workspace and the params), `fail` (answers
 * `conflict`) and `kernel` (calls the protocol method `params.method` with `params.params` through `kernel.call`, as
 * `init.ts` code would). An eval answers its code back. It loads no init file: a user init file it was given is
 * reported as failed to load. It declares no `tool/before` hook: every tool call is allowed.
 */

import {
  type EvalParams,
  type EvalResult,
  type KernelCall,
  KernelMethodsForHosts,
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
    methods: ["echo", "fail", "kernel"].map((name) => ({ name, origin: "fake" })),
    views: [],
    widgets: [],
    keys: [],
    jobs: [],
    windowModules: [],
    agents: null,
    slots: [],
    toolHooks: [],
    mcp: [],
    tools: [],
    uris: [],
    readers: [],
    searchProviders: [],
    settings: [],
    errors: [],
  };
  endpoint.notify(WorkspaceNotices.registry, registry);
  const errors = init.userInit === undefined ? [] : [{ file: init.userInit, message: "the fake loads no init files" }];
  return { loaded: [], errors };
});

endpoint.handle(WorkspaceMethods.call, (params) => {
  const call = params as MethodCall;
  if (call.method === "fail") throw new RpcFailure("conflict", "the fake refuses");
  if (call.method === "kernel") return endpoint.call(KernelMethodsForHosts.call, call.params as KernelCall);
  return { workspaceId, method: call.method, params: call.params };
});

endpoint.handle(WorkspaceMethods.toolBefore, () => "allow");

endpoint.handle(
  WorkspaceMethods.eval,
  (params): EvalResult => ({ output: `${workspaceId}: ${(params as EvalParams).code}` }),
);
