/**
 * What the kernel and its hosts say to each other (#396): the init data of each kind of host, the methods each side
 * answers, and the notices each side sends. Every message goes through an `Endpoint` (`rpc.ts`); a host runs in a
 * supervised `Worker` (`supervisor.ts`). The protocol windows speak is `@omfp/protocol`; nothing here reaches a window.
 */

import type { ThreadEvent } from "@omfp/core";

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
} as const;

// ── Workspace host: `.omfp/init.ts` and live eval ──────────────────────────────────────────────────────────────

/** Init data of a workspace host. */
export interface WorkspaceInit {
  workspaceId: string;
  /** The workspace folder; its `.omfp/init.ts`, when present, is loaded as a cordis plugin. */
  path: string;
  /** The user's init file, loaded before the workspace's, when present. */
  userInit?: string;
  /**
   * Deadline of an eval's synchronous part (ms), under `node:vm`: a loop that never yields fails the eval instead of
   * the host. The kernel keeps it below its own call and heartbeat deadline. Default 1000.
   */
  evalTimeoutMs?: number;
}

/** What a workspace host's `init` answers. */
export interface WorkspaceReady {
  /** The init files that loaded, in load order (absolute paths). */
  loaded: string[];
  /** The init files that failed to load, with their error. */
  errors: { file: string; message: string }[];
}

/** Kernel → workspace host: calls. */
export const WorkspaceMethods = {
  /** `MethodCall` → the method's result: a method `init.ts` or an eval defined. */
  call: "workspace.call",
  /** `EvalParams` → `EvalResult`. */
  eval: "workspace.eval",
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

/** Workspace host → kernel: notices. */
export const WorkspaceNotices = {
  /** `Registry`: everything the workspace defines now, sent after every change. */
  registry: "workspace.registry",
} as const;

/** What a workspace defines now. */
export interface Registry {
  /** Methods callable through `workspace.call`, with the file or eval that defined each. */
  methods: { name: string; origin: string }[];
}
