/**
 * What the kernel's subagents feature (`features/subagents.ts`) and a thread host's `task` tools
 * (`pi/features/subagents.ts`) say to each other (AGT-422), kept free of pi imports so the kernel does not load the pi
 * SDK for them. A subagent is a child thread: the kernel creates, follows and ends it; the host only asks.
 */

import type { JsonObject } from "@omfp/core";
import type { ChildAgent, DeclaredThinkingLevel } from "../../../contracts.ts";

/** Thread host → kernel: calls (through `kernel.call`, as the thread's agent; anyone else is `unauthorized`). */
export const SubagentKernelMethods = {
  /** `{}` → `UserAgentsDir`: where the user's agent definitions are. */
  userDir: "subagents.user_dir",
  /** `StartParams` → `StartAnswer`: creates one child thread per task and sends each its task. */
  start: "subagents.start",
  /** `WaitParams` → `WaitAnswer`: the next result of the caller's children (`task_wait`). */
  wait: "subagents.wait",
  /** `{ waitId }` → `{}`: ends the caller's `subagents.wait` call `waitId` now (its tool call was aborted). */
  waitCancel: "subagents.wait_cancel",
  /** `{}` → `RunningChildren`: the caller's `task` children whose result will still reach it (AGT-520). */
  running: "subagents.running",
} as const;

/** Kernel → thread host: calls. */
export const SubagentHostMethods = {
  /** `Delivery` → `null`: the results of ended children, as a message that starts a turn (AGT-382). */
  deliver: "subagents.deliver",
} as const;

/** `customType` of the message delivering children's results to their parent's session (AGT-382, AGT-387). */
export const RESULT_MESSAGE = "subagent_result";

/** Result of `subagents.user_dir`. */
export interface UserAgentsDir {
  /** `<config>/agents`; `null` when the daemon has no config folder. */
  dir: string | null;
}

/** Thinking levels exposed by `task.effort` (AGT-529). */
export const SUBAGENT_EFFORT_LEVELS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const satisfies readonly DeclaredThinkingLevel[];

/** One child to start. */
export interface StartItem {
  /** Its key in the call's card: the item's `name`, else its position from 1. */
  key: string;
  task: string;
  /** The item's `name`: the child's title; without one the task names it as any first message does. */
  title?: string;
  /** Windows may show it but not send it anything (AGT-421). */
  readOnly: boolean;
  agent: ChildAgent;
  /** Its model, when the item or its agent kind chose one; else it runs its parent's. */
  model?: { provider: string; modelId: string };
  /** Soft cap on its model requests (AGT-467). */
  budget?: number;
  /** Its thinking level, over the one it would inherit (AGT-529). */
  effort?: (typeof SUBAGENT_EFFORT_LEVELS)[number];
}

/** Result of `subagents.running`. */
export interface RunningChildren {
  threadIds: string[];
}

/** Params of `subagents.start`. */
export interface StartParams {
  /** The `task` call: its card follows the children (PRT-391). */
  toolCallId: string;
  tasks: StartItem[];
}

/** Result of `subagents.start`. */
export interface StartAnswer {
  children: { threadId: string; key: string; agent: string }[];
  /** The card's first `details` (`progress`, `results`, `async`). */
  details: JsonObject;
}

/** Params of `subagents.wait`. */
export interface WaitParams {
  /** Thread ids or card keys of the children to wait for; all of the caller's without. */
  ids?: string[];
  /** Names the wait so `subagents.wait_cancel` can end it. */
  waitId?: string;
}

/** Result of `subagents.wait`: what the agent reads, and the result records (`details.results`). */
export interface WaitAnswer {
  text: string;
  results: JsonObject[];
  /** The wait was cancelled before a result came. */
  interrupted?: true;
}

/** Params of the host's `subagents.deliver`. */
export interface Delivery {
  text: string;
  /** One result record, or `{ results }` for several. */
  details: JsonObject;
}
