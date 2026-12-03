/**
 * What a thread host's agent tools say to the kernel and back (#396), next to `contracts.ts`: the kernel methods the
 * `agents` feature defines for the hosts' plumbing (reached through the host's `kernel.call`, so they run with the
 * thread's agent as principal; not protocol methods, so the method catalogue leaves them out), and the methods a
 * thread host answers for the `interactions` feature. Plain names and types only: both the kernel and the hosts
 * import this module. The agents' protocol methods (`agents.notify`, `agents.open_file`, `agents.set_title`, PRT-452)
 * are `@omfp/protocol`'s.
 */

import type { Resolution } from "@omfp/core";
import type { CardAnswer, InteractionResponse } from "@omfp/protocol";

/** Kernel methods for agents (`kernel.call` of a thread host; any other principal gets `unauthorized`, PRT-451). */
export const AgentMethods = {
  /**
   * `ReadUri` → `UriContent`: an `omfp://` resource (docs, the method catalogue, the built-in widgets), a
   * `thread://` transcript or the caller's child threads (`agents/thread-uri.ts`), or a `job://` background job of the
   * caller or the list of them (`jobs/job-uri.ts`), or a URI of a scheme the caller's workspace declares
   * (`ctx.agents.uri`, read in its host: `agents/declared-uris.ts`).
   */
  read: "agents.read",
  /** `{}` → `AgentContext`: what the conventions say about the thread's workspace, read before every run. */
  context: "agents.context",
  /** `ThreadWait` → `ThreadWaitAnswer`: waits until another thread is done (`omfp_thread_wait`). */
  threadWait: "agents.thread_wait",
  /** `{ waitId }` → `{}`: ends the caller's `agents.thread_wait` call `waitId` now (its tool call was aborted). */
  threadWaitCancel: "agents.thread_wait_cancel",
  /**
   * `{ toolCallId }` → `{}`: cancels the caller's running read of a declared scheme or reader made by that tool call.
   */
  readCancel: "agents.read_cancel",
  /**
   * `ReadFile` → `FileText`: a local file read by the file reader `reader` the caller's workspace declares
   * (`ctx.agents.reader`, read in its host: `agents/declared-uris.ts`); `not_found` when it declares none of that name.
   */
  readFile: "agents.read_file",
} as const;

/** Methods a thread host answers for the kernel's `interaction.respond` and `card.answer`. */
export const ThreadHostMethods = {
  /** `InteractionAnswer` → `null`: answers a pending dialog; `already_resolved` when it is no longer pending. */
  respond: "thread.interaction_respond",
  /** `{ toolCallId, answer: CardAnswer }` → `null`: ends a waiting `omfp_card`; `already_resolved` when none waits. */
  cardAnswer: "thread.card_answer",
} as const;

/** A thread's transcript (`thread://<id>`) or the caller's child threads (`thread://`), read-only, for `read`. */
export const THREAD_SCHEME = "thread://";
/** A background job of the caller's agent (`job://<id-or-name>`) or the list of them (`job://`), read-only, for `read`. */
export const JOB_SCHEME = "job://";

/** Params of `agents.read`. */
export interface ReadUri {
  uri: string;
  /** The `read` call reading it: `agents.read_cancel` names it to cancel a declared scheme's read. */
  toolCallId?: string;
}

/** Params of `agents.read_file`. */
export interface ReadFile {
  /** The declared reader's name. */
  reader: string;
  /** The file's absolute path. */
  path: string;
  /** What the agent's path names inside the file (`<file>:<selector>`). */
  selector?: string;
  offset?: number;
  limit?: number;
  /** The `read` call reading it: `agents.read_cancel` names it to cancel the read. */
  toolCallId?: string;
}

/** What an `omfp://`, `thread://` or `job://` read answers. */
export interface UriContent {
  text: string;
  contentType: "text/markdown" | "application/json" | "text/plain";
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
