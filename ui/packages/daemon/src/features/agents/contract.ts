/**
 * What a thread host's agent tools say to the kernel and back (#396), next to `contracts.ts`: the kernel methods the
 * `agents` feature defines for agents only (reached through the host's `kernel.call`, so they run with the thread's
 * agent as principal; the method catalogue leaves them out), and the methods a thread host answers for the
 * `interactions` feature. Plain names and types only: both the kernel and the hosts import this module.
 */

import type { Resolution } from "@omfp/core";
import type { CardAnswer, InteractionResponse, NotifySent, Urgency } from "@omfp/protocol";

/** Kernel methods for agents (`kernel.call` of a thread host; any other principal gets `unauthorized`). */
export const AgentMethods = {
  /** `ReadUri` → `UriContent`: an `omfp://` resource (docs, the method catalogue, the built-in widgets). */
  read: "agents.read",
  /** `{}` → `AgentContext`: what the conventions say about the thread's workspace, read before every run. */
  context: "agents.context",
  /** `{ title }` → `{}`: sets the thread's title (`set_thread_title`). */
  setTitle: "agents.set_title",
  /** `{ title, body, urgency? }` → `NotifySent`: notifies the user about the thread (`omfp_notify`). */
  notify: "agents.notify",
  /** `{ path, line? }` → `{ connection }`: asks the user's window to open a file (`omfp_open_file`). */
  openFile: "agents.open_file",
  /** `ThreadWait` → `ThreadWaitAnswer`: waits until another thread is done (`omfp_thread_wait`). */
  threadWait: "agents.thread_wait",
  /** `{ waitId }` → `{}`: ends the caller's `agents.thread_wait` call `waitId` now (its tool call was aborted). */
  threadWaitCancel: "agents.thread_wait_cancel",
  /** `{ workspaceId? }` → `{ text }`: checks the workspace's init files and widgets (`omfp_workspace_check`). */
  workspaceCheck: "agents.workspace_check",
} as const;

/** Methods a thread host answers for the kernel's `interaction.respond` and `card.answer`. */
export const ThreadHostMethods = {
  /** `InteractionAnswer` → `null`: answers a pending dialog; `already_resolved` when it is no longer pending. */
  respond: "thread.interaction_respond",
  /** `{ toolCallId, answer: CardAnswer }` → `null`: ends a waiting `omfp_card`; `already_resolved` when none waits. */
  cardAnswer: "thread.card_answer",
} as const;

/** Params of `agents.read`. */
export interface ReadUri {
  uri: string;
}

/** What an `omfp://` read answers. */
export interface UriContent {
  text: string;
  contentType: "text/markdown" | "application/json" | "text/plain";
}

/** Params of `agents.notify`. */
export interface AgentNotify {
  title: string;
  body: string;
  urgency?: Urgency;
}

export type { NotifySent };

/** Params of `agents.open_file`. */
export interface AgentOpenFile {
  path: string;
  line?: number;
}

/** Params of `agents.thread_wait`. */
export interface ThreadWait {
  threadId: string;
  promptId?: string;
  timeoutSeconds?: number;
  /** Names the wait so `agents.thread_wait_cancel` can end it. */
  waitId?: string;
}

/** What `omfp_thread_wait` answers (AGT-043). */
export interface ThreadWaitAnswer {
  threadId: string;
  status: "done" | "needs_attention" | "stopped" | "failed" | "timeout";
  lastAssistantText: string;
}

/** What the conventions need from the kernel (`agents.context`). */
export interface AgentContext {
  threadId: string;
  workspace: { id: string; name: string; path: string };
  /**
   * Folders whose `AGENTS.md` (pi's candidates: `AGENTS.override.md`, `AGENTS.md`, `CLAUDE.md`, …) the agent loads
   * besides pi's own (the workspace folder and its ancestors).
   */
  agentsDirs: string[];
  /** Files the agent loads as they are (absolute paths), from an explicit `ctx.agents.context` list. */
  agentsFiles: string[];
  /** The prompt `ctx.agents.context` adds, if any. */
  prompt?: string;
}

/** Params of `thread.interaction_respond`. */
export interface InteractionAnswer {
  interactionId: string;
  response: InteractionResponse;
  resolution: Resolution;
}

/** Params of `thread.card_answer`. */
export interface CardAnswerToHost {
  toolCallId: string;
  answer: CardAnswer;
}
