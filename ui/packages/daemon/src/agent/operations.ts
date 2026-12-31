/**
 * Everything a thread may ask beyond the conversation (DMN-1725). Each group can be implemented independently.
 * Port names and timeouts stay stable across this refactor. The agent owns how to fulfil each operation.
 */
import { availableSlashCommand, compactionResult, decode, isObject } from "@omfp/core";
import { type AvailableModels, type ContextUsage, Count, type JobOutput, type SessionUsage } from "@omfp/protocol";
import { nothing, request } from "../capability.ts";
import type { CardAnswerToHost } from "../features/agents/contract.ts";
import type { BackgroundNotice } from "../features/jobs/contract.ts";
import type { ThreadMcpState, ThreadServerState } from "../features/mcp/servers.ts";
import { Image, LONG_CALL_DEADLINE_MS as long } from "./conversation.ts";

const { arrayOf, bool, int, maybe, num, oneOf, optional, record, str, struct, tagged } = decode;
const nullable =
  <T>(read: decode.Decoder<T>) =>
  (value: unknown) =>
    value === null ? null : read(value);
const yes = (value: unknown) => (value === true ? (true as const) : decode.fail());
const context = record<ContextUsage>({
  tokens: Count,
  contextWindow: Count,
  percent: num,
  compactionThresholdTokens: optional(Count),
});
const model = struct({ provider: str, name: str, id: str });
const choice = { model: nullable(model), thinkingLevel: str };
const selected = struct(choice);
export type ModelChoiceState = decode.Of<typeof selected>;
const available = record<AvailableModels>({
  models: arrayOf(
    struct({
      id: str,
      name: str,
      provider: str,
      label: optional(str),
      rank: optional(num),
      description: optional(str),
      thinkingLevels: optional(arrayOf(str)),
      defaultThinkingLevel: optional(str),
      isDefault: optional(bool),
      older: optional(bool),
    }),
  ),
});

export const Models = {
  list: request("models.list", nothing, available, long),
  /** The level and the levels the new model takes come from the account's catalog, for a harness that needs them. */
  set: request(
    "models.set",
    struct({ provider: str, modelId: str, thinkingLevel: optional(str), thinkingLevels: optional(arrayOf(str)) }),
    selected,
    long,
  ),
  levels: request("models.levels", nothing, struct({ levels: arrayOf(str) })),
  setThinking: request("models.set_thinking", struct({ level: str }), selected),
  current: request("models.current", nothing, struct({ ...choice, contextUsage: optional(context) })),
};

const usage = record<SessionUsage>({
  cost: num,
  context: maybe(context),
  tokens: struct({ input: Count, output: Count, cacheRead: Count, cacheWrite: Count, total: Count }),
});
const facts = struct({
  sessionId: str,
  sessionFile: nullable(str),
  messageCount: Count,
  model: nullable(str),
  thinkingLevel: str,
  usage,
});
export type SessionFacts = decode.Of<typeof facts>;

/** Navigation needs the entry identity and its parents. Preserve the agent's other entry data for the renderer. */
interface Branch {
  readonly entry: {
    readonly type: string;
    readonly id: string;
    readonly parentId: string | null;
    readonly timestamp: string;
  };
  readonly children: readonly Branch[];
  readonly label?: string;
}
function isForest(nodes: unknown): nodes is Branch[] {
  if (!Array.isArray(nodes)) return false;
  const todo: unknown[] = [...nodes];
  while (todo.length) {
    const node = todo.pop();
    if (!isObject(node) || !Array.isArray(node.children) || !isObject(node.entry)) return false;
    const { type, id, parentId, timestamp } = node.entry;
    if (
      typeof type !== "string" ||
      typeof id !== "string" ||
      typeof timestamp !== "string" ||
      (parentId !== null && typeof parentId !== "string") ||
      (node.label !== undefined && typeof node.label !== "string")
    )
      return false;
    for (const child of node.children) todo.push(child);
  }
  return true;
}
const forest = (nodes: unknown) => (isForest(nodes) ? nodes : decode.fail());
const queueEdit = struct({ message: str, queue: oneOf(["steering", "followUp"]) });
export type QueueEdit = decode.Of<typeof queueEdit>;
const bashResult = struct({
  output: str,
  cancelled: bool,
  truncated: bool,
  exitCode: optional(int),
  fullOutputPath: optional(str),
  fullOutputError: optional(str),
});
export const TITLE_TIMEOUT_MS = 120_000;

export const Queue = {
  queueRemove: request("session.queue_remove", queueEdit, struct({ removed: yes, images: optional(arrayOf(Image)) })),
  queuePromote: request(
    "session.queue_promote",
    struct({ message: str, queue: oneOf(["followUp"]) }),
    struct({ promoted: yes }),
  ),
};

export const Sessions = {
  ...Queue,
  compact: request("session.compact", struct({ instructions: optional(str) }), compactionResult, long),
  tree: request("session.tree", nothing, struct({ tree: forest, leafId: nullable(str) })),
  navigate: request(
    "session.navigate",
    struct({ entryId: str, summarize: optional(bool), instructions: optional(str) }),
    struct({ cancelled: bool, aborted: optional(bool), editorText: optional(str) }),
    long,
  ),
  label: request("session.label", struct({ entryId: str, label: optional(str) }), nothing),
  commands: request("session.commands", nothing, struct({ commands: arrayOf(availableSlashCommand) })),
  bash: request(
    "session.bash",
    struct({ command: str, excludeFromContext: optional(bool) }),
    bashResult,
    24 * 60 * 60_000,
  ),
  facts: request("session.facts", nothing, facts),
  title: request(
    "session.title",
    struct({ context: str }),
    struct({ title: nullable(str) }),
    TITLE_TIMEOUT_MS + 10_000,
  ),
};

const server = record<ThreadServerState>({
  state: oneOf(["configured", "connecting", "connected", "failed", "disabled"]),
  tools: optional(Count),
  error: optional(str),
});
function states(value: unknown): ThreadMcpState {
  if (!isObject(value)) return decode.fail();
  return Object.fromEntries(Object.entries(value).map(([name, state]) => [name, server(state)]));
}
export const Servers = {
  servers: request("mcp.servers", struct({}), states),
  reconnect: request("mcp.reconnect", struct({ name: optional(str) }), states, long),
};

const card = record<CardAnswerToHost>({
  toolCallId: str,
  answer: tagged("kind", {
    cancel: struct({ kind: oneOf(["cancel"]) }),
    submit: struct({ kind: oneOf(["submit"]), value: decode.json }),
  }),
});
export const Cards = { cardAnswer: request("thread.card_answer", card, nothing) };
export const Children = {
  deliver: request("subagents.deliver", struct({ text: str, details: decode.object }), nothing),
};
const ended = record<JobOutput>({
  jobId: str,
  command: str,
  exitCode: nullable(int),
  signal: nullable(int),
  name: maybe(str),
  omittedLines: Count,
  output: str,
  state: oneOf(["completed", "failed", "cancelled"]),
});
const notice = record<BackgroundNotice>({
  jobId: str,
  command: str,
  name: optional(str),
  lines: arrayOf(str),
  stopped: bool,
  slowMs: optional(num),
});
export const Jobs = {
  ended: request("thread.background_ended", ended, nothing),
  notice: request("thread.background_notice", notice, nothing),
};
export const Voice = {
  recordVoiceLog: request(
    "thread.voice_log",
    struct({ turns: arrayOf(struct({ role: oneOf(["user", "assistant"]), text: str })) }),
    nothing,
    long,
  ),
};

export const Operations = Object.freeze({
  ...Models,
  ...Sessions,
  ...Servers,
  ...Cards,
  ...Children,
  ...Jobs,
  ...Voice,
});
