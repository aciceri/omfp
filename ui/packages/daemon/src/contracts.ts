/**
 * What the kernel and its hosts say to each other (#396): the init data of each kind of host, the methods each side
 * answers, and the notices each side sends. Every message goes through an `Endpoint` (`rpc.ts`); a host runs in a
 * supervised `Worker` (`supervisor.ts`). The protocol windows speak is `@omfp/protocol`; nothing here reaches a window.
 */

import { decode, type ThreadEvent, type ThreadState } from "@omfp/core";
import type { AgentQueueMode, JobDefinition, Modus, ThreadSummary, WorkspaceBinding } from "@omfp/protocol";
import type { ChildAgent } from "./agent/subagents.ts";
import { nothing, request } from "./capability.ts";
import type { DeclaredSettings } from "./workspace/settings.ts";

// ── Thread host: one pi session ──────────────────────────────────────────────────────────────────────────────────

/** The model a thread host runs. */
export type ModelChoice =
  /**
   * A provider and model of pi's catalog, with the credentials of `agentDir`. `fallback`: nobody asked for it, so pi's
   * own configured default goes first (DMN-2040).
   */
  | { provider: string; id: string; fallback?: true }
  /**
   * A scripted model for tests (pi-ai's faux provider): `faux` is the path of a module whose default export is a
   * `FauxScript` (`pi/faux.ts`), loaded inside the host.
   */
  | { faux: string };

/** Facts the kernel assigns to every worker generation (DMN-1727). */
export interface AgentScope {
  /** Wall-clock deadline of the kernel's init RPC, when sent by the supervisor. */
  initDeadlineAt?: number;
  threadId: string;
  workspaceId: string;
  /** The session's cwd, either its assigned checkout or the workspace folder. */
  cwd: string;
  /** The thread's own session directory: its newest session is resumed, else a new one is created there. */
  sessionDir: string;
  /** The thread's depth: 0 without a parent, 1 for a child (AGT-420). */
  depth: number;
}

/** Pi-specific input for its thread host. */
export interface ThreadInit extends AgentScope {
  /** Eligible aliases for managed, asynchronous delegation. */
  readonly swarm?: readonly string[];
  /** pi's agent directory of this daemon (credentials, settings); never the user's `~/.pi/agent`. */
  agentDir: string;
  model: ModelChoice;
  /** Additional chat-model providers from the user's init file, without credentials. */
  modelProviders?: readonly DeclaredModelProvider[];
  /**
   * Threads at this depth start no children (`task`): the workspace's `agents.maxDepth` when the host starts
   * (AGT-411).
   */
  maxDepth: number;
  /** The session gets pi's `codemode` tool: the workspace's `agents.codemode` when the host starts (AGT-412). */
  codemode: boolean;
  /** pi's automatic compaction: the workspace's `agents.compaction` when the host starts (AGT-434). */
  compaction: SessionCompaction;
  /** pi's automatic retries: the workspace's `agents.retry` when the host starts (AGT-435). */
  retry: SessionRetry;
  /** How pi delivers queued steers and follow-ups: the workspace's `agents.queue` when the host starts (DMN-1361). */
  queue: SessionQueue;
  /** The `local://` folder (DMN-1020): its own, or for a child its topmost parent's, which it shares (AGT-422). */
  localDir: string;
  /** The agent kind of a child `task` started (AGT-422); absent for any other thread. */
  agent?: ChildAgent;
  /**
   * The thread's tool list (AGT-500): the only tools its session registers, exact names; `[]` none at all. Absent for
   * a thread with every tool.
   */
  tools?: string[];
}

/** pi's compaction settings of a thread session (AGT-434): `agents.compaction` with its default `enabled`. */
export interface SessionCompaction {
  enabled: boolean;
  reserveTokens?: number;
  keepRecentTokens?: number;
}

/** pi's retry settings of a thread session (AGT-435): `agents.retry` with its default `enabled`. */
export interface SessionRetry {
  enabled: boolean;
  maxRetries?: number;
  baseDelayMs?: number;
  /** pi's `maxAgentDelayMs`: the longest delay before an attempt. */
  maxDelayMs?: number;
}

/** pi's queue modes of a thread session (DMN-1361, AGT-506): `agents.queue` with its defaults. */
export interface SessionQueue {
  steering: AgentQueueMode;
  followUp: AgentQueueMode;
}

/** What a thread host's `init` answers. */
export interface ThreadReady {
  sessionId: string;
  sessionFile: string;
  /** An existing session was resumed. */
  resumed: boolean;
}

/** A finalized spoken turn in a Live transcript; neither role carries any instruction authority. */
export interface VoiceLogTurn {
  role: "user" | "assistant";
  text: string;
}

/** Ordered after earlier events on the same private port. No thread identity comes from the caller (DMN-2119). */
export const ThreadDelivery = Object.freeze({ delivered: request("thread.events.delivered", nothing, nothing) });

/** Thread host → kernel: notices. */
export const ThreadNotices = {
  /** `ThreadEvent`: one input of the thread reducer, in order. */
  event: "thread.event",
} as const;

/** The payload of `thread.event`. */
export type ThreadEventNotice = ThreadEvent;

/** Thread host → kernel: calls. */
export const KernelMethodsForThreads = {
  /** `EvalParams` → `EvalResult`: runs code in the thread's workspace host (the agent's `omfp_eval` tool). */
  eval: "kernel.workspace_eval",
  /**
   * `KernelCall` → the method's result: any protocol method, run with the thread's agent as principal, so an agent
   * reaches everything a window does.
   */
  call: "kernel.call",
} as const;

/** Params of `kernel.call`. */
export interface KernelCall {
  readonly method: string;
  readonly params: unknown;
}

/** Only an installed adapter may grant these calls (DMN-1777). The named method owns its payload and result. */
const opaque = (value: unknown) => value;
export const KernelRequests = Object.freeze({
  call: request(
    KernelMethodsForThreads.call,
    decode.exact(decode.record<KernelCall>({ method: decode.str, params: opaque })),
    opaque,
  ),
  eval: request(
    KernelMethodsForThreads.eval,
    decode.exact(decode.struct({ code: decode.str, name: decode.optional(decode.str) })),
    decode.record<EvalResult>({ output: decode.str }),
  ),
});

// ── Workspace host: `.omfp/init.ts` and live eval ──────────────────────────────────────────────────────────────

/** Init data of a workspace host. */
export interface WorkspaceInit {
  /** The window bundle's import-map exports for a staged widget (DMN-1798). */
  readonly webDir?: string;
  /** Ignore user model declarations when their runtime is absent (DMN-1764). */
  readonly models?: boolean;
  workspaceId: string;
  /** The workspace folder; its `.omfp/init.ts`, when present, is loaded as a cordis plugin. */
  path: string;
  /** The user's init file (`~/.config/omfp/init.ts` by default), loaded before the workspace's, when present. */
  userInit?: string;
  /**
   * The host's own cache folder (`<dataDir>/cache/workspaces/<workspaceId>`), emptied at every start: the loader
   * writes its rewritten copies of the init files and of the modules they import there, one folder per load.
   */
  cacheDir: string;
  /**
   * Where its plugins keep their data (`<dataDir>/workspaces/<workspaceId>/plugins`): `ctx.dataDir` is
   * `<pluginsDir>/<plugin name>`, made on first use and never emptied.
   */
  pluginsDir: string;
  /**
   * Deadline of an eval's synchronous part (ms), under `node:vm`: a loop that never yields fails the eval instead of
   * the host. The kernel keeps it below its own call and heartbeat deadline. Default 1000.
   */
  evalTimeoutMs?: number;
}

/**
 * Init data of the user host (DMN-1272): the workspace host's machinery without a workspace, loading the user's init
 * file alone so the kernel has its daemon-wide declarations (`ctx.settings`, `ctx.keys.bind`) and windows its methods
 * (`user.call`). It answers `init` and `workspace.reload` with a `WorkspaceReady`, `workspace.call` and
 * `workspace.stopping`, and sends `workspace.registry` notices.
 */
export interface UserInit {
  /** The user's init file (`~/.config/omfp/init.ts` by default); an absent file declares nothing. */
  userInit: string;
  /** Only supplied when the user host may access the model runtime (DMN-1764). */
  readonly agentDir?: string;
  /** The host's own cache folder (`<dataDir>/cache/user`), emptied at every start, as `WorkspaceInit.cacheDir`. */
  cacheDir: string;
  /** Where its plugins keep their data (`<dataDir>/plugins`), as `WorkspaceInit.pluginsDir`. */
  pluginsDir: string;
}

/** An init file that failed to load, and why (`<file>:<line>:<column>: …` when the error has a position). */
export interface InitError {
  file: string;
  message: string;
}

/** What a workspace host's `init` and `workspace.reload` answer. */
export interface WorkspaceReady {
  /** The init files that loaded, in load order (absolute paths). */
  loaded: string[];
  /** The init files that failed to load, with their error. */
  errors: InitError[];
}

/** Kernel → workspace or user host: provider calls (DMN-1470). */
export const VcsMethods = {
  complete: "vcs.complete",
  find: "vcs.find",
  base: "vcs.base",
  pull: "vcs.pull",
  close: "vcs.close",
} as const;

/** Kernel → workspace host (and, for `call`, `reload` and `stopping`, the user host): calls. */
export const WorkspaceMethods = {
  /** `MethodCall` → the method's result: a method `init.ts` or an eval defined. */
  call: "workspace.call",
  /** `EvalParams` → `EvalResult`. */
  eval: "workspace.eval",
  prepare: "workspace.plugin_prepare",
  activate: "workspace.plugin_activate",
  discard: "workspace.plugin_discard",
  /**
   * `null` → `WorkspaceReady`: disposes the init files' plugins and loads them again with their whole import graph
   * fresh (Emacs' `load-file`); evals stay. Editing an init file does nothing until this is called.
   */
  reload: "workspace.reload",
  /** `ToolCall` → `ToolDecision`: asks the `tool/before` hooks, in registration order; `"allow"` when none decides. */
  toolBefore: "workspace.tool_before",
  /**
   * `JobRun` → `null` once the `run` function of the declared job `name` started (`not_found` without one). Its end
   * comes as a `workspace.job_ended` notice; the run also ends when its job is disposed.
   */
  jobRun: "workspace.job_run",
  /** `JobStop` → `null`: aborts the run's signal (no error when it already ended). */
  jobStop: "workspace.job_stop",
  /**
   * `ToolRun` → `ToolResult` once the `run` of the agent tool `name` (`ctx.agents.tool`) ended (`not_found` without
   * one); its partial results come as `workspace.tool_update` notices before. A run that throws fails the call with
   * its message; a cancelled run fails with `aborted` at once.
   */
  toolCatalog: "workspace.tool_catalog",
  toolRun: "workspace.tool_run",
  /** `ToolCancel` → `null`: aborts the run's signal; a cancel that comes before its run keeps it from running. */
  toolCancel: "workspace.tool_cancel",
  /**
   * `ToolCall` → `boolean`: whether this call of a declared tool whose `readOnly` is a function changes nothing (the
   * function's answer; `false` when it throws or the tool has none).
   */
  toolReadOnly: "workspace.tool_read_only",
  /** `SearchProviderRun` → `SearchProviderOutcome`: tries the declared providers in order. */
  searchRun: "workspace.search_run",
  /** `{ runId }` → `null`: cancels a search, even if it has not started yet. */
  searchCancel: "workspace.search_cancel",
  /**
   * `UriRead` → `UriText` once the URI scheme `ctx.agents.uri` declared answered `uri` (`not_found` without one): its
   * `list` for the bare `<scheme>://` when it has one, else its `read`. A cancelled read fails with `aborted` at once.
   */
  uriRead: "workspace.uri_read",
  /**
   * `FileRead` → `FileText` once the file reader `ctx.agents.reader` declared under `reader` answered the file at
   * `path` (`not_found` without one). A cancelled read fails with `aborted` at once.
   */
  fileRead: "workspace.file_read",
  /**
   * `ReadCancel` → `null`: aborts the signal of a declared scheme's or reader's read; a cancel that comes before its
   * read keeps it from running.
   */
  readCancel: "workspace.read_cancel",
  /**
   * `null` → `null` once the plugins' `daemon/stopping` listeners settled: the daemon is stopping and terminates the
   * host next (the kernel waits a bounded time).
   */
  stopping: "workspace.stopping",
} as const;

/** Who called a plugin method: a window's client name and connection number, else `window: null`. */
export interface MethodCaller {
  client: string;
  window: number | null;
}

/** Params of `workspace.call`. */
export interface MethodCall {
  method: string;
  params: unknown;
  caller: MethodCaller;
}

/** Params of an eval: TypeScript run as a cordis plugin body with `ctx` in scope. */
export interface EvalParams {
  readonly activation?: string;
  code: string;
  /**
   * The eval's name: a later eval with the same name replaces it, and every registration of the earlier one is
   * undone. Without a name the eval is anonymous and stays until the host restarts.
   */
  name?: string;
}

/**
 * Result of an eval: the value the code returns (`return`), printed with `Bun.inspect`. A failing eval (syntax error,
 * throw, synchronous timeout) answers an `RpcFailure` with code `eval_failed`.
 */
export interface EvalResult {
  readonly output: string;
}

/** Params of `workspace.tool_before`: a tool call an agent is about to make. */
export interface ToolCall {
  threadId: string;
  tool: string;
  args: unknown;
}

/** What a `tool/before` hook decides: run the call, refuse it, or ask the user this question first. */
export type { ToolDecision } from "./agent/approval.ts";

/** Params of `workspace.job_run`; the kernel picks `runId`. */
export interface JobRun {
  name: string;
  runId: string;
}

/** Params of `workspace.job_stop`. */
export interface JobStop {
  runId: string;
}

/** An agent tool as the workspace's init files declare it (`ctx.agents.tool`), without its code. */
export interface DeclaredTool {
  name: string;
  /** The tool's name as the windows show it; the name when not given. */
  label: string;
  description: string;
  /** JSON Schema of the arguments (a TypeBox schema is one). */
  parameters: Record<string, unknown>;
  /**
   * The tool changes nothing: it runs without asking in every approval mode. `"per-call"`: its `readOnly` function
   * tells for each call (`workspace.tool_read_only`).
   */
  readOnly: boolean | "per-call";
}

/** One block of a tool result: pi's text and image content. */
export type ToolContent = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

/** What an agent tool's run answers (pi's tool result): content for the model, details for the windows. */
export interface ToolResult {
  content: ToolContent[];
  details?: unknown;
}

/** A coherent view of workspace tools and hooks in one worker generation (DMN-1736). */
export interface ToolCatalog {
  readonly activation: string;
  readonly tools: readonly DeclaredTool[];
}

/** Params of `workspace.tool_run`; the kernel picks `runId`. */
export interface ToolRun {
  readonly activation?: string;
  runId: string;
  name: string;
  threadId: string;
  toolCallId: string;
  args: unknown;
}

/** Params of `workspace.tool_cancel`. */
export interface ToolCancel {
  runId: string;
}

/** A pi thinking level, the keys of a model's `thinkingLevelMap` and `samplingParamsByThinkingLevel`. */
export const THINKING_LEVELS = Object.freeze(["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const);
export type DeclaredThinkingLevel = (typeof THINKING_LEVELS)[number];
export function isLevel(level: string): level is DeclaredThinkingLevel {
  return THINKING_LEVELS.some((l) => l === level);
}

/** How pi sends the thinking level to a declared model, a subset of pi's `openai-completions` compat. */
export type DeclaredThinkingFormat =
  | "openai"
  | "openrouter"
  | "deepseek"
  | "together"
  | "zai"
  | "qwen"
  | "qwen-chat-template"
  | "string-thinking";

/** A JSON value of a declared model's sampling parameters. */
export type DeclaredJson = string | number | boolean | null | DeclaredJson[] | { [key: string]: DeclaredJson };

/** One model declared for an OpenAI Chat Completions endpoint. */
export interface DeclaredChatModel {
  id: string;
  name?: string;
  contextWindow?: number;
  maxTokens?: number;
  /** Whether the model thinks, so pi offers thinking levels and sends one (DMN-1696). */
  reasoning?: boolean;
  /** The provider value pi sends for each level; `null` hides the level. */
  thinkingLevelMap?: Partial<Record<DeclaredThinkingLevel, string | null>>;
  compat?: { thinkingFormat?: DeclaredThinkingFormat; supportsReasoningEffort?: boolean };
  /** Fields merged into every request body. */
  samplingParams?: Record<string, DeclaredJson>;
  /** `samplingParams` per thinking level, merged over `samplingParams`. */
  samplingParamsByThinkingLevel?: Partial<Record<DeclaredThinkingLevel, Record<string, DeclaredJson>>>;
}

/** An OpenAI Chat Completions provider from `ctx.models.defineProvider`, without credentials. */
export interface DeclaredModelProvider {
  id: string;
  baseUrl: string;
  /** Name of an environment variable, never its value. */
  apiKeyEnv?: string;
  models: DeclaredChatModel[];
}

/** A provider of the built-in `web_search` tool, without its code. */
export interface DeclaredSearchProvider {
  name: string;
  description?: string;
}

/** The data a declared search provider supplies to `web_search`. */
export interface SearchProviderResult {
  answer?: string;
  sources: { title: string; url: string; snippet?: string; publishedDate?: string }[];
}

/** The workspace host's first valid search result, if any, and notes on preceding attempts. */
export type SearchProviderOutcome = { notes: string[] } & (
  | { provider: string; result: SearchProviderResult }
  | { provider?: never; result?: never }
);

/** Params of `workspace.search_run`; the kernel picks `runId`. */
export interface SearchProviderRun {
  runId: string;
  threadId: string;
  toolCallId: string;
  query: string;
}

/** A URI scheme agents read with `read`, as the workspace's init files declare it (`ctx.agents.uri`), without its code. */
export interface DeclaredUri {
  /** The scheme without `://` (`https`, `pr`). */
  scheme: string;
  /** What its URIs are, as `read`'s description tells the model. */
  description: string;
}

/** Params of `workspace.uri_read`; the kernel picks `readId`. */
export interface UriRead {
  readId: string;
  uri: string;
  threadId: string;
  /** The workspace's top-level folders (absolute paths). */
  folders: string[];
}

/** Params of `workspace.read_cancel`. */
export interface ReadCancel {
  readId: string;
}

/** A file reader agents' `read` uses, as the workspace's init files declare it (`ctx.agents.reader`), without its code. */
export interface DeclaredReader {
  /** Its name (`archive`, `sqlite`): a later declaration of the same name shadows it. */
  name: string;
  /** What it reads and its selectors, as `read`'s description tells the model. */
  description: string;
  /** The file name endings it reads, lowercase with their dot (`.zip`, `.tar.gz`). */
  extensions: string[];
}

/** Params of `workspace.file_read`; the kernel picks `readId`. */
export interface FileRead {
  readId: string;
  /** The declared reader's name. */
  reader: string;
  /** The file's absolute path. */
  path: string;
  /** What the path names inside the file (`<file>:<selector>`), when it names something. */
  selector?: string;
  /** The agent's `offset` and `limit`, for a reader that pages its answer itself. */
  offset?: number;
  limit?: number;
  threadId: string;
  /** The workspace's top-level folders (absolute paths). */
  folders: string[];
}

/** What a reader answers: `paged` when it applied `offset` and `limit` itself, so the core shows its text as it is. */
export interface FileText extends UriText {
  paged: boolean;
}

/** What a declared scheme's read answers. */
export interface UriText {
  text: string;
  contentType: "text/markdown" | "application/json" | "text/plain";
}

/** Payload of `workspace.tool_update`: a partial result of a running tool. */
export interface ToolUpdate {
  runId: string;
  partial: ToolResult;
}

/** Workspace host → kernel: notices. */
export const WorkspaceNotices = {
  /** `Registry`: everything the workspace defines now, sent after every change. */
  registry: "workspace.registry",
  /** `JobOutput`: a line a running job logged. */
  jobOutput: "workspace.job_output",
  /** `JobEnded`: a run started by `workspace.job_run` ended. */
  jobEnded: "workspace.job_ended",
  /** `ToolUpdate`: a partial result of an agent tool's run (`call.update`). */
  toolUpdate: "workspace.tool_update",
} as const;

/** Payload of `workspace.job_output`. */
export interface JobOutput {
  runId: string;
  text: string;
}

/** Payload of `workspace.job_ended`: `error` when the run threw or was aborted, else `result` (`Bun.inspect`). */
export interface JobEnded {
  runId: string;
  error?: string;
  result?: string;
}

/** Workspace host and user host → kernel: calls. */
export const KernelMethodsForHosts = {
  /**
   * `KernelCall` → the method's result: any protocol method, run with the workspace (a workspace host) or the user
   * (the user host) as principal.
   */
  call: KernelRequests.call.name,
  /** `AuthToken` → `string | null`: the provider's current access token (OAuth refreshed as pi does); user host only. */
  authToken: "kernel.auth_token",
  /**
   * `ThreadFollow` → `FollowedThread`: the thread's state now, then each of its events as a `host.thread_event`
   * notice until `kernel.thread_unfollow` or the host exits. A workspace host follows its own workspace's threads.
   */
  follow: "kernel.thread_follow",
  /** `ThreadUnfollow` → `null`. */
  unfollow: "kernel.thread_unfollow",
  /** `ThreadSignal` → `null`: a `signal` transient frame on `thread/<id>` to the windows following it. */
  signal: "kernel.thread_signal",
  /** `{ threadId }` → `null`: opens pi for a successful Live connection, the user host only (DMN-1669). */
  prepareVoiceLog: "kernel.prepare_thread_voice_log",
  /** `{ threadId, turns: VoiceLogTurn[] }` → `null`: the user host only (DMN-1669). */
  recordVoiceLog: "kernel.thread_voice_log",
} as const;

/** Params of `kernel.auth_token`. */
export interface AuthToken {
  providerId: string;
}

/** Params of `kernel.thread_follow`; `followId` is the host's own, unique among its follows. */
export interface ThreadFollow {
  followId: string;
  threadId: string;
}

/** What `kernel.thread_follow` answers. */
export interface FollowedThread {
  state: ThreadState;
  summary: ThreadSummary;
}

/** Params of `kernel.thread_unfollow`. */
export interface ThreadUnfollow {
  followId: string;
}

/** Params of `kernel.thread_signal`. */
export interface ThreadSignal {
  threadId: string;
  name: string;
  data: unknown;
}

/** Kernel → workspace host and user host: notices. */
export const HostNotices = {
  /**
   * `AgentCall`: an agent's call of a protocol method settled, sent to the user host and to the host of the agent's
   * workspace, which emit it to their plugins as `agent/call`.
   */
  agentCall: "host.agent_call",
  /**
   * `HostLifecycle`: a window closed (to the user host and every running workspace host) or a thread was stopped,
   * archived or deleted (to the user host and its workspace's host when running); emitted as `window/closed` and
   * `thread/stopped`.
   */
  lifecycle: "host.lifecycle",
  /** `ThreadEventOf`: one event of a thread the host follows (`kernel.thread_follow`). */
  threadEvent: "host.thread_event",
} as const;

/** Payload of `host.lifecycle`. */
export type HostLifecycle =
  | { event: "window/closed"; windowId: number }
  | { event: "thread/stopped"; threadId: string };

/** Payload of `host.thread_event`. */
export interface ThreadEventOf {
  followId: string;
  event: ThreadEvent;
}

/**
 * Payload of `host.agent_call` and of the `agent/call` event (`ctx.on("agent/call", (call) => …)`): one call a
 * thread's agent made of a protocol method, once it settled. `params` is a copy whose strings over 200 characters are
 * cut to 200 and `…`, and whose `terminals.input` `data` reads `[redacted]`.
 */
export interface AgentCall {
  /** When it settled (Unix ms). */
  at: number;
  /** The thread whose agent made it. */
  threadId: string;
  /** The caller's client name (`thread/<threadId>`). */
  client: string;
  method: string;
  params: unknown;
  /** The error's message when it failed; `null` when it answered. */
  error: string | null;
}

/** A view's layout as `views.json` writes it: a widget name, `[widget, props]` or `[container, props, ...children]`. */
export type LayoutNode = string | readonly [string, Readonly<Record<string, unknown>>, ...LayoutNode[]];

/** A view as `views.json` writes it. */
export interface ViewSpec {
  title: string;
  layout: LayoutNode;
}

/** Which `AGENTS.md` files the workspace's agents load, and a prompt added to their system prompt. */
export interface AgentsContext {
  /**
   * `"self"` (the default): the workspace folder's own only; a list: also these files (absolute paths, resolved from
   * the declaring file).
   */
  agentsFiles?: "self" | string[];
  prompt?: string;
}

/**
 * What a workspace defines now. Every entry names its origin: the init file that declared it (absolute path), or
 * `eval:<name>` (`eval:#<n>` for an anonymous eval). When two origins declare the same key, the latest live one is
 * listed and the earlier one comes back once it is disposed. Paths are absolute, resolved from the declaring file
 * (from the workspace folder for an eval).
 */
export interface Registry {
  /** Set when this host has providers (the definitions and callbacks stay in the host). */
  vcs?: true;
  /** Methods callable through `workspace.call`, by name. */
  methods: { name: string; origin: string }[];
  /** Views, in declaration order (DMN-1280). */
  views: ({ id: string; origin: string } & ViewSpec)[];
  /** Window-side widget modules, by name. */
  widgets: { name: string; path: string; origin: string }[];
  /** Key bindings, by mode and keys. */
  keys: (WorkspaceBinding & { origin: string })[];
  /** Declared jobs, by name, with their defaults filled in; `run`: the job is a function run by the host. */
  jobs: { name: string; job: JobDefinition; run: boolean; runHash?: string; origin: string }[];
  /** Modules every window on the workspace loads, by path. */
  windowModules: { path: string; origin: string }[];
  /** The agents' context; `null` when nothing declares one. */
  agents: (AgentsContext & { origin: string }) | null;
  /** Shell slots filled by a widget name or a module path, by slot name. */
  slots: { name: string; ref: string; origin: string }[];
  /** The `tool/before` hooks, in the order they are asked. */
  toolHooks: { origin: string }[];
  /**
   * MCP servers declared with `ctx.mcp.define`, by name: each config an `mcpServers` entry (stdio `command`/`args`, or
   * `url`), as declared.
   */
  mcp: { name: string; config: Record<string, unknown>; origin: string }[];
  /** Agent tools declared with `ctx.agents.tool`, by name. */
  tools: (DeclaredTool & { origin: string })[];
  /** Providers declared with `ctx.agents.searchProvider`, in declaration order. */
  searchProviders: (DeclaredSearchProvider & { origin: string })[];
  /** URI schemes declared with `ctx.agents.uri`, by scheme. */
  uris: (DeclaredUri & { origin: string })[];
  /** File readers declared with `ctx.agents.reader`, by name. */
  readers: (DeclaredReader & { origin: string })[];
  /**
   * Every `ctx.settings` declaration, in declaration order (the user's init file before the workspace's): merged in
   * that order, later values win (DMN-1203).
   */
  settings: { declared: DeclaredSettings; origin: string }[];
  /** The ways of working `ctx.modi.define` declares, in declaration order; sent only by the user host, when any. */
  modi?: Modus[];
  /** Chat model providers; sent only by the user host when it has any. */
  modelProviders?: DeclaredModelProvider[];
  /** The init files that failed at the last load. */
  errors: InitError[];
}
