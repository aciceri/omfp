/**
 * The API of init files and live evals (#396), imported as `@omfp/daemon/workspace`. A workspace host runs a cordis
 * root context; the user's init file, the workspace's `.omfp/init.ts` (a child of the user's) and every eval are
 * cordis plugins under it, and receive a `Context` with the services of `services.ts`:
 *
 * - `ctx.methods.define(name, handler)`: a method the kernel calls through `workspace.call`;
 * - `ctx.views.define(id, { title, layout })`, `ctx.widgets.define(name, path)`, `ctx.keys.bind(keys, command, ...args)`,
 *   `ctx.jobs.define(name, spec)`, `ctx.window.load(path)`, `ctx.agents.context({ agentsFiles, prompt? })`,
 *   `ctx.shell.slot(name, ref)`: declarations windows and agents read from the workspace's registry;
 * - `ctx.agents.tool({ name, label?, description, parameters, readOnly?, run })`: a tool the workspace's agents call,
 *   run in the workspace host (`AgentToolDefinition`);
 * - `ctx.on("tool/before", (call) => "allow" | "deny" | { ask } | undefined)`: approvals of agents' tool calls;
 * - `ctx.settings({ ui?, daemon?, agents? })`: settings, merged in declaration order (the user's init file first);
 *   `ui` and `daemon` only from the user's init file, which the daemon also loads alone in its user host;
 * - `ctx.omfp`: the workspace's id and folder;
 * - `ctx.call(method, params)`: any protocol method of the daemon, typed by `@omfp/protocol`'s `Methods`, run with the
 *   workspace as principal (a window-only or agent-only method is `unauthorized`). Neither `ctx.omfp` nor `ctx.call`
 *   exists in the user host: a plugin that needs them declares `inject: ["omfp"]` and loads in workspaces only.
 *
 * Every declaration belongs to the calling plugin and is undone when it is disposed (its init file reloads, its eval
 * is replaced, the host restarts); declaring a key again shadows the earlier declaration until the later one goes.
 *
 * An init file default-exports `apply(ctx)` or a plugin object `{ inject?, apply(ctx) }` (`InitPlugin`); a module
 * exporting `apply` (and `inject`) itself works too. The host loads it through its own loader (`loader.ts`), which
 * points `@omfp/…` and `cordis` imports at the host's own copies, so values imported from here (`Context`, `Service`)
 * are the ones the root was built with.
 */

import type { Context, Inject } from "cordis";

export { Context, Service } from "cordis";
export type {
  AgentsContext,
  LayoutNode,
  ToolCall,
  ToolContent,
  ToolDecision,
  ToolResult,
  ViewSpec,
} from "../contracts.ts";
export type { JobRunContext, JobRunFunction, MethodHandler, ToolHook } from "./registry.ts";
export {
  AgentsService,
  type CallFunction,
  CallService,
  DISPOSED,
  type JobSpec,
  JobsService,
  KeysService,
  MethodsService,
  OmfpService,
  type SettingsFunction,
  SettingsService,
  ShellService,
  ViewsService,
  WidgetsService,
  WindowService,
} from "./services.ts";
export type { DeclaredSettings } from "./settings.ts";
export type { AgentToolDefinition, ToolRunCall } from "./tools.ts";

/** A plugin object an init file can default-export. */
export interface InitPluginObject {
  inject?: Inject;
  apply(ctx: Context): unknown;
}

/** What an init file default-exports. */
export type InitPlugin = ((ctx: Context) => unknown) | InitPluginObject;
