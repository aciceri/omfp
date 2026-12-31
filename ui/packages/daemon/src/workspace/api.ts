/**
 * The API of init files and live evals (#396), imported as `@omfp/daemon/workspace`. A workspace host runs a cordis
 * root context; the user's init file, the workspace's `.omfp/init.ts` (a child of the user's) and every eval are
 * cordis plugins under it, and receive a `Context` with the services of `services.ts`:
 *
 * - `ctx.methods.define(name, handler)`: a method windows call, through `workspace.call` in a workspace host and
 *   through `user.call` (daemon-wide) in the user host; `handler(params, caller)` gets the calling window
 *   (`caller.window`, its connection number, `null` when no window called);
 * - `ctx.views.define(id, { title, layout })`, `ctx.widgets.define(name, path)`, `ctx.keys.bind(keys, command, ...args)`,
 *   `ctx.jobs.define(name, spec)`, `ctx.window.load(path)`, `ctx.agents.context({ agentsFiles?, prompt? })`,
 *   `ctx.shell.slot(name, ref)`: declarations windows and agents read from the workspace's registry;
 *   `ctx.agents.context({ prompt }, name)` adds a named prompt before the unnamed context (AGT-511);
 * - `ctx.agents.tool({ name, label?, description, parameters, readOnly?, run })`: a tool the workspace's agents call,
 *   run in the workspace host (`AgentToolDefinition`); `ctx.agents.searchProvider(name, { description?, search })`:
 *   a fallback provider for `web_search` (`SearchProviderDefinition`); `ctx.agents.uri(scheme, { description, read, list? })`: a URI
 *   scheme their `read` takes, read in the workspace host (`AgentUriDefinition`, omfp://docs/uris);
 *   `ctx.agents.reader({ name, description, extensions, read })`: a reader of local files their `read` takes by
 *   extension, `<file>:<selector>` naming something inside, read in the workspace host (`AgentReaderDefinition`,
 *   omfp://docs/readers);
 * - `ctx.modi.define(id, { title, description?, views?, keys? })`: a way of working windows switch to, in the user's
 *   init file only (`ModusSpec`, omfp://docs/modi);
 * - `ctx.vcs.define(name, { root, files, base })`: a provider of file inventories and base revisions (DMN-1470);
 * - `ctx.on("tool/before", (call) => "allow" | "deny" | { ask } | undefined)`: approvals of agents' tool calls;
 * - `ctx.on("agent/call", (call) => …)`: told after each call an agent made of a protocol method (`AgentCall`): in
 *   the user host every agent's, in a workspace host its own agents'; never waited for;
 * - `ctx.on("window/closed", (windowId) => …)`, `ctx.on("thread/stopped", (threadId) => …)` (stopped, archived or
 *   deleted; in a workspace host its own threads) and `ctx.on("daemon/stopping", () => …)` (awaited a few seconds at
 *   most before the host is terminated): lifecycle events;
 * - `ctx.threads.follow(threadId, (event) => …)`: the thread's state and summary now, then its events
 *   (`ThreadEvent`), until `stop()` or the plugin's disposal; `ctx.threads.signal(threadId, name, data)`: a
 *   momentary value for the windows showing the thread (`onThreadSignal` in a window);
 * - `ctx.threads.prepareVoiceLog(threadId)` and `ctx.threads.recordVoiceLog(threadId, turns)`: the user host only:
 *   open pi when a Live connection succeeds, and save its spoken transcript without prompting (DMN-1669);
 * - `ctx.auth.token(providerId)`: the user host only: the current access token of one of pi's providers (OAuth
 *   refreshed as pi does), `undefined` without a credential; a plugin injecting `auth` loads in the user host only;
 * - `ctx.dataDir`: the calling plugin's own folder (`<data>/plugins/<name>` in the user host,
 *   `<data>/workspaces/<id>/plugins/<name>` in a workspace host; `name` the nearest named plugin's), made on first
 *   use and never emptied, for its files or its own `bun:sqlite` database;
 * - `ctx.settings({ ui?, daemon?, agents?, threads?, telemetry? })`: settings, merged in declaration order (the user's
 *   init file first); `ui`, `daemon`, `threads` and `telemetry` (OpenTelemetry export) only from the user's init file,
 *   which the daemon also loads alone in its user host;
 * - `ctx.omfp`: the workspace's id and folder;
 * - `ctx.call(method, params)`: any protocol method of the daemon, typed by `@omfp/protocol`'s `Methods`, run with the
 *   workspace (the user, in the user host) as principal (a window-only or agent-only method is `unauthorized`).
 *   `ctx.omfp` does not exist in the user host: a plugin that needs it declares `inject: ["omfp"]` and loads in
 *   workspaces only.
 *
 * A method handler answers an error code by throwing `RpcFailure(code, message)` (`bad_request`, `not_found`, …);
 * anything else it throws is `internal`.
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
  AgentCall,
  AgentsContext,
  FollowedThread,
  LayoutNode,
  MethodCaller,
  SearchProviderResult,
  ToolCall,
  ToolContent,
  ToolDecision,
  ToolResult,
  UriText,
  ViewSpec,
  VoiceLogTurn,
} from "../contracts.ts";
export { RpcFailure } from "../rpc.ts";
export type { TelemetryProtocol, TelemetrySettings, TelemetrySignal } from "../telemetry/config.ts";
export type { ModusBinding, ModusSpec } from "./modi.ts";
export type { AgentReaderDefinition, FileReadCall, ReaderAnswer } from "./readers.ts";
export type { JobRunContext, JobRunFunction, MethodHandler, ToolHook } from "./registry.ts";
export type { SearchProviderCall, SearchProviderDefinition } from "./search-providers.ts";
export {
  AgentsService,
  AuthService,
  type CallFunction,
  CallService,
  DISPOSED,
  type FollowedThreadHandle,
  type JobSpec,
  JobsService,
  KeysService,
  MethodsService,
  ModiService,
  OmfpService,
  type SettingsFunction,
  SettingsService,
  ShellService,
  ThreadsService,
  VcsService,
  ViewsService,
  WidgetsService,
  WindowService,
} from "./services.ts";
export type { DeclaredSettings, SettingsDeclaration } from "./settings.ts";
export type { AgentToolDefinition, ToolRunCall } from "./tools.ts";
export type { AgentUriDefinition, UriAnswer, UriReadCall } from "./uris.ts";
export type { VcsBlob, VcsProvider } from "./vcs.ts";

/** A plugin object an init file can default-export. */
export interface InitPluginObject {
  inject?: Inject;
  apply(ctx: Context): unknown;
}

/** What an init file default-exports. */
export type InitPlugin = ((ctx: Context) => unknown) | InitPluginObject;
