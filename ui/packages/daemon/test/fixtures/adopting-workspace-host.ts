/**
 * A workspace host whose start makes a thread in its own workspace (as an init file awaiting `threads.create` would)
 * before it answers `init`: a call waiting for that start finds the workspace adopted. Otherwise it declares nothing.
 */

import {
  type KernelCall,
  KernelMethodsForHosts,
  type Registry,
  type WorkspaceInit,
  WorkspaceMethods,
  WorkspaceNotices,
  type WorkspaceReady,
} from "../../src/contracts.ts";
import { serveHost } from "../../src/supervisor.ts";

const endpoint = serveHost<WorkspaceInit>(async (endpoint, init): Promise<WorkspaceReady> => {
  const registry: Registry = {
    methods: [],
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
  const call: KernelCall = {
    method: "threads.create",
    params: { workspace: { id: init.workspaceId }, title: "adopted at init" },
  };
  await endpoint.call(KernelMethodsForHosts.call, call);
  return { loaded: [], errors: [] };
});

endpoint.handle(WorkspaceMethods.toolBefore, () => "allow");
