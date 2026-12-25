/** AGT-422, AGT-544. The shared child-thread requests. The worker resolves roles and tools.
 * The daemon owns the admitted batch and the role kept across restarts. */
import { decode, type JsonObject } from "@omfp/core";
import { THINKING_LEVELS } from "../contracts.ts";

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

/** `customType` of the message delivering children's results to their parent's session (AGT-382, AGT-387). */
export const RESULT_MESSAGE = "subagent_result";

/** Result of `subagents.user_dir`. */
export interface UserAgentsDir {
  /** `<config>/agents`; `null` when the daemon has no config folder. */
  dir: string | null;
}

/** Thinking levels exposed by `task.effort` (AGT-529). */
export const SUBAGENT_EFFORT_LEVELS = THINKING_LEVELS;

const { bounded, exact, optional, struct, where, str } = decode;
const text = where(str, (value) => value.length <= 1_048_576);
const nonempty = where(text, (value) => value.trim() !== "");
const name = where(nonempty, (value) => value.length <= 4096);

export { name as ChildName };

// Leave room for an equally large prompt and JSON escaping in a saved role.
const tools = where(bounded(name, 4096), (list) => list.reduce((n, tool) => n + tool.length, 0) <= 1_048_576);
/** A stored null keeps the session defaults. An empty list grants no tools. */
export const ChildAgent = exact(
  struct({
    name,
    prompt: text,
    tools: (value: unknown) => (value === null ? null : tools(value)),
  }),
);
export type ChildAgent = decode.Of<typeof ChildAgent>;

const StartItem = exact(
  struct({
    key: name,
    task: nonempty,
    title: optional(name),
    readOnly: decode.bool,
    agent: ChildAgent,
    model: optional(exact(struct({ provider: name, modelId: name }))),
    budget: optional(where(decode.int, (value) => value >= 1)),
    effort: optional(decode.oneOf(SUBAGENT_EFFORT_LEVELS)),
  }),
);
export type StartItem = decode.Of<typeof StartItem>;

/** Result of `subagents.running`. */
export interface RunningChildren {
  threadIds: string[];
}

export const CHILD_BATCH_LIMIT = 64;

/** Params of `subagents.start`. */
export const StartParams = where(
  exact(struct({ toolCallId: name, tasks: bounded(StartItem, CHILD_BATCH_LIMIT, 1) })),
  ({ tasks }) => new Set(tasks.map((item) => item.key.toLowerCase())).size === tasks.length,
);
export type StartParams = decode.Of<typeof StartParams>;

/** Result of `subagents.start`. */
export interface StartAnswer {
  children: { threadId: string; key: string; agent: string }[];
  /** The card's first `details` (`progress`, `results`, `async`). */
  details: JsonObject;
}

/** Params of `subagents.wait`. */
export const WaitParams = exact(struct({ ids: optional(bounded(name, 4096)), waitId: optional(name) }));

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
