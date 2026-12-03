/**
 * What the kernel and its hosts say to each other (#396): the init data of each kind of host, the methods each side
 * answers, and the notices each side sends. Every message goes through an `Endpoint` (`rpc.ts`); a host runs in a
 * supervised `Worker` (`supervisor.ts`). The protocol windows speak is `@omfp/protocol`; nothing here reaches a window.
 */

import type { ThreadEvent } from "@omfp/core";
import type { JobDefinition, WorkspaceBinding } from "@omfp/protocol";
import type { DeclaredSettings } from "./workspace/settings.ts";

// ── Thread host: one pi session ──────────────────────────────────────────────────────────────────────────────────

/** The model a thread host runs. */
export type ModelChoice =
  /** A provider and model of pi's catalog, with the credentials of `agentDir`. */
  | { provider: string; id: string }
  /**
   * A scripted model for tests (pi-ai's faux provider): `faux` is the path of a module whose default export is a
   * `FauxScript` (`pi/faux.ts`), loaded inside the host.
   */
  | { faux: string };

/** Init data of a thread host. */
export interface ThreadInit {
  threadId: string;
  workspaceId: string;
  /** The workspace folder: the session's cwd. */
  cwd: string;
  /** The thread's own session directory: its newest session is resumed, else a new one is created there. */
  sessionDir: string;
  /** pi's agent directory of this daemon (credentials, settings); never the user's `~/.pi/agent`. */
  agentDir: string;
  model: ModelChoice;
  /**
   * Threads at this depth start no children (`task`): the workspace's `agents.maxDepth` when the host starts
   * (AGT-411).
   */
  maxDepth: number;
  /** The session gets pi's `codemode` tool: the workspace's `agents.codemode` when the host starts (AGT-412). */
  codemode: boolean;
  /** The thread's depth: 0 without a parent, 1 for a child (AGT-420). */
  depth: number;
  /** The `local://` folder (DMN-1020): its own, or for a child its topmost parent's, which it shares (AGT-422). */
  localDir: string;
  /** The agent kind of a child `task` started (AGT-422); absent for any other thread. */
  agent?: ChildAgent;
}

/** The agent kind a child thread runs (AGT-385, AGT-422), fixed when `task` created it. */
export interface ChildAgent {
  name: string;
  /** Appended to pi's system prompt: the kind's prompt and the `task` call's shared context. */
  prompt: string;
  /** pi tool names: its whole tool set; `null` keeps a thread's own. */
  tools: string[] | null;
}

/** What a thread host's `init` answers. */
export interface ThreadReady {
  sessionId: string;
  sessionFile: string;
  /** An existing session was resumed. */
  resumed: boolean;
}

/** Kernel → thread host: calls. */
export const ThreadMethods = {
  /** `{ text, behavior? }` → `PromptAccepted`: answers once pi accepted the prompt, before the run ends. */
  prompt: "thread.prompt",
  /** `null` → `null`: aborts the running turn, if any. */
  abort: "thread.abort",
} as const;

/** Params of `thread.prompt`. */
export interface PromptParams {
  text: string;
  /** While the agent runs: steer the current run, or queue a follow-up (pi's `streamingBehavior`). */
  behavior?: "steer" | "followUp";
}

/** Result of `thread.prompt`. */
export interface PromptAccepted {
  promptId: string;
}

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
  method: string;
  params: unknown;
}

// ── Workspace host: `.omfp/init.ts` and live eval ──────────────────────────────────────────────────────────────

/** Init data of a workspace host. */
export interface WorkspaceInit {
  workspaceId: string;
  /** The workspace folder; its `.omfp/init.ts`, when present, is loaded as a cordis plugin. */
  path: string;
  /** The user's init file (`~/.config/omfp-next/init.ts` by default), loaded before the workspace's, when present. */
  userInit?: string;
  /**
   * The host's own cache folder (`<dataDir>/cache/workspaces/<workspaceId>`), emptied at every start: the loader
   * writes its rewritten copies of the init files and of the modules they import there, one folder per load.
   */
  cacheDir: string;
  /**
   * Deadline of an eval's synchronous part (ms), under `node:vm`: a loop that never yields fails the eval instead of
   * the host. The kernel keeps it below its own call and heartbeat deadline. Default 1000.
   */
  evalTimeoutMs?: number;
}

/**
 * Init data of the user host (DMN-1205): the workspace host's machinery without a workspace, loading the user's init
 * file alone so the kernel has its daemon-wide declarations (`ctx.settings`, `ctx.keys.bind`). It answers `init` and
 * `workspace.reload` with a `WorkspaceReady` and sends `workspace.registry` notices; nothing else.
 */
export interface UserInit {
  /** The user's init file (`~/.config/omfp-next/init.ts` by default); an absent file declares nothing. */
  userInit: string;
  /** The host's own cache folder (`<dataDir>/cache/user`), emptied at every start, as `WorkspaceInit.cacheDir`. */
  cacheDir: string;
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

/** Kernel → workspace host: calls. */
export const WorkspaceMethods = {
  /** `MethodCall` → the method's result: a method `init.ts` or an eval defined. */
  call: "workspace.call",
  /** `EvalParams` → `EvalResult`. */
  eval: "workspace.eval",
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
  toolRun: "workspace.tool_run",
  /** `ToolCancel` → `null`: aborts the run's signal; a cancel that comes before its run keeps it from running. */
  toolCancel: "workspace.tool_cancel",
} as const;

/** Params of `workspace.call`. */
export interface MethodCall {
  method: string;
  params: unknown;
}

/** Params of an eval: TypeScript run as a cordis plugin body with `ctx` in scope. */
export interface EvalParams {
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
  output: string;
}

/** Params of `workspace.tool_before`: a tool call an agent is about to make. */
export interface ToolCall {
  threadId: string;
  tool: string;
  args: unknown;
}

/** What a `tool/before` hook decides: run the call, refuse it, or ask the user this question first. */
export type ToolDecision = "allow" | "deny" | { ask: string };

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
  /** The tool changes nothing: it runs without asking in every approval mode. */
  readOnly: boolean;
}

/** One block of a tool result: pi's text and image content. */
export type ToolContent = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

/** What an agent tool's run answers (pi's tool result): content for the model, details for the windows. */
export interface ToolResult {
  content: ToolContent[];
  details?: unknown;
}

/** Params of `workspace.tool_run`; the kernel picks `runId`. */
export interface ToolRun {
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

/** Workspace host → kernel: calls. */
export const KernelMethodsForWorkspaces = {
  /** `KernelCall` → the method's result: any protocol method, run with the workspace as principal. */
  call: "kernel.call",
} as const;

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
   * `"top-level"`: those of the workspace folder's top-level folders; `"self"`: the workspace folder's own; a list:
   * these files (absolute paths, resolved from the declaring file).
   */
  agentsFiles: "top-level" | "self" | string[];
  prompt?: string;
}

/**
 * What a workspace defines now. Every entry names its origin: the init file that declared it (absolute path), or
 * `eval:<name>` (`eval:#<n>` for an anonymous eval). When two origins declare the same key, the latest live one is
 * listed and the earlier one comes back once it is disposed. Paths are absolute, resolved from the declaring file
 * (from the workspace folder for an eval).
 */
export interface Registry {
  /** Methods callable through `workspace.call`, by name. */
  methods: { name: string; origin: string }[];
  /** Views, by id. */
  views: ({ id: string; origin: string } & ViewSpec)[];
  /** Window-side widget modules, by name. */
  widgets: { name: string; path: string; origin: string }[];
  /** Key bindings, by mode and keys. */
  keys: (WorkspaceBinding & { origin: string })[];
  /** Declared jobs, by name, with their defaults filled in; `run`: the job is a function run by the host. */
  jobs: { name: string; job: JobDefinition; run: boolean; origin: string }[];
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
  /**
   * Every `ctx.settings` declaration, in declaration order (the user's init file before the workspace's): merged in
   * that order, later values win (DMN-1203).
   */
  settings: { declared: DeclaredSettings; origin: string }[];
  /** The init files that failed at the last load. */
  errors: InitError[];
}
