/**
 * A workspace host for the approval tests: one `tool/before` hook denying any call whose args mention `danger`, and a
 * method `crash` after which the host throws at its top level, as a crashing worker does.
 */

import { type Registry, type ToolCall, WorkspaceMethods, WorkspaceNotices } from "../../src/contracts.ts";
import { serveHost } from "../../src/supervisor.ts";

const endpoint = serveHost(() => {
  const registry: Registry = {
    methods: [{ name: "crash", origin: "guard" }],
    views: [],
    widgets: [],
    keys: [],
    jobs: [],
    windowModules: [],
    agents: null,
    slots: [],
    toolHooks: [{ origin: "guard" }],
    mcp: [],
    tools: [],
    uris: [],
    readers: [],
    searchProviders: [],
    settings: [],
    errors: [],
  };
  endpoint.notify(WorkspaceNotices.registry, registry);
  return { loaded: [], errors: [] };
});

endpoint.handle(WorkspaceMethods.toolBefore, (params) =>
  JSON.stringify((params as ToolCall).args).includes("danger") ? "deny" : "allow",
);

endpoint.handle(WorkspaceMethods.call, () => {
  setTimeout(() => {
    throw new Error("the guard workspace host crashed");
  }, 0);
  return null;
});
