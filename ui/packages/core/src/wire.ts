/**
 * The payloads of the reducer's events (`event.ts`) in their JSON form: pi's messages and session events
 * (`@earendil-works/pi-ai`, `@earendil-works/pi-coding-agent` 1.7.0) and the daemon's dialog, presentation and
 * subagent payloads.
 *
 * Two kinds of records. Closed structs (events, dialog requests) decode their declared fields and drop every other
 * key: the reducer keeps them through the decoders below. Open records (messages, content blocks, streaming updates)
 * keep unknown keys: the reducer keeps them as received, so their types end in an index signature.
 */

import {
  arrayOf,
  bool,
  type Decoder,
  fail,
  int,
  json,
  object,
  oneOf,
  optional,
  record,
  str,
  withDefault,
} from "./decode.ts";
import { isObject, type JsonObject, type JsonValue } from "./json.ts";

// ---------------------------------------------------------------------------------------------------------------------
// Messages and content blocks (open records)

/** pi-ai's stop reasons; `pending` while the message streams, `deferred` for a result fetched later. */
export type StopReason = "pending" | "stop" | "length" | "toolUse" | "error" | "aborted" | "deferred";

export interface TextContent {
  type: "text";
  text?: string;
  textSignature?: string;
  [key: string]: unknown;
}

export interface ThinkingContent {
  type: "thinking";
  thinking?: string;
  thinkingSignature?: string;
  itemId?: string;
  narration?: boolean;
  [key: string]: unknown;
}

export interface RedactedThinkingContent {
  type: "redactedThinking";
  data?: string;
  [key: string]: unknown;
}

export interface FallbackContent {
  type: "fallback";
  [key: string]: unknown;
}

export interface AnthropicServerToolContent {
  type: "anthropicServerTool";
  [key: string]: unknown;
}

export interface ImageContent {
  type: "image";
  data?: string;
  mimeType?: string;
  url?: string;
  [key: string]: unknown;
}

/** A tool-call block. While it streams, `partialArgs` holds the argument JSON received so far. */
export interface ToolCall {
  type: "toolCall";
  id?: string;
  name?: string;
  arguments?: JsonObject;
  intent?: string;
  partialArgs?: string;
  [key: string]: unknown;
}

export type AssistantContent =
  | TextContent
  | ThinkingContent
  | RedactedThinkingContent
  | FallbackContent
  | AnthropicServerToolContent
  | ImageContent
  | ToolCall;

export type UserContent = TextContent | ImageContent;

export interface AssistantMessage {
  role?: "assistant";
  content?: AssistantContent[];
  api?: string;
  provider?: string;
  model?: string;
  usage?: JsonObject;
  stopReason?: StopReason;
  timestamp?: number;
  responseId?: string;
  errorMessage?: string;
  [key: string]: unknown;
}

export interface UserMessage {
  role: "user";
  content?: string | UserContent[];
  timestamp?: number;
  [key: string]: unknown;
}

export interface ToolResultMessage {
  role: "toolResult";
  toolCallId?: string;
  toolName?: string;
  content?: UserContent[];
  isError?: boolean;
  timestamp?: number;
  [key: string]: unknown;
}

const OTHER_MESSAGE_ROLES = [
  "developer",
  "bashExecution",
  "pythonExecution",
  "custom",
  "hookMessage",
  "branchSummary",
  "compactionSummary",
  "fileMention",
] as const;

/** Roles whose records the reducer only stores. */
export type OtherMessageRole = (typeof OTHER_MESSAGE_ROLES)[number];

export interface OtherMessage {
  role: OtherMessageRole;
  [key: string]: unknown;
}

/** A transcript message, discriminated by `role`. */
export type AgentMessage = UserMessage | (AssistantMessage & { role: "assistant" }) | ToolResultMessage | OtherMessage;

const AGENT_MESSAGE_ROLES: readonly string[] = ["user", "assistant", "toolResult", ...OTHER_MESSAGE_ROLES];

const ASSISTANT_CONTENT_TYPES: readonly string[] = [
  "text",
  "thinking",
  "redactedThinking",
  "fallback",
  "anthropicServerTool",
  "image",
  "toolCall",
];

/** `value` as an open record when its `key` is one of `tags` (its other keys decode leniently), else `undefined`. */
function openRecord<T>(value: unknown, key: string, tags: readonly string[]): T | undefined {
  const tag = isObject(value) ? value[key] : undefined;
  return typeof tag === "string" && tags.includes(tag) ? (value as T) : undefined;
}

/** An `AgentMessage`: any object whose `role` is known. */
export const agentMessage: Decoder<AgentMessage> = (value) =>
  openRecord<AgentMessage>(value, "role", AGENT_MESSAGE_ROLES) ?? fail();

/** `value` as a content block when its `type` is known, else `undefined`. */
export function assistantContent(value: unknown): AssistantContent | undefined {
  return openRecord(value, "type", ASSISTANT_CONTENT_TYPES);
}

/** The `content` of an assistant message when it decodes (every block known), else `undefined`. */
export function assistantContentList(value: unknown): AssistantContent[] | undefined {
  return Array.isArray(value) && value.every((item) => assistantContent(item) !== undefined) ? value : undefined;
}

// ---------------------------------------------------------------------------------------------------------------------
// Streaming updates of one assistant message (`message_update.assistantMessageEvent`, open records)

const ASSISTANT_MESSAGE_EVENT_TYPES = [
  "start",
  "text_start",
  "text_delta",
  "text_end",
  "thinking_start",
  "thinking_delta",
  "thinking_end",
  "toolcall_start",
  "toolcall_delta",
  "toolcall_end",
  "done",
  "error",
] as const;

export type AssistantMessageEventType = (typeof ASSISTANT_MESSAGE_EVENT_TYPES)[number];

/**
 * pi-ai's `AssistantMessageEvent`: `*_start` opens the block at `contentIndex`, `*_delta` appends `delta` to it,
 * `text_end`/`thinking_end` carry its whole text as `content`, `toolcall_end` the complete call as `toolCall`. pi
 * attaches the whole partial message as `partial` to each; the daemon drops it and gives a `*_start` the block it
 * opened as `block` instead (pi's `partial.content[contentIndex]`: a tool call's `id` and `name`). `start`, `done` and
 * `error` change nothing here: `message_start` and `message_end` carry the same message.
 */
export interface AssistantMessageEvent {
  type: AssistantMessageEventType;
  contentIndex?: number;
  delta?: string;
  content?: string;
  toolCall?: ToolCall;
  /** The block a `*_start` opened (daemon). */
  block?: AssistantContent;
  /** pi's partial message, when not stripped. */
  partial?: AssistantMessage;
  [key: string]: unknown;
}

export const assistantMessageEvent: Decoder<AssistantMessageEvent> = (value) =>
  openRecord<AssistantMessageEvent>(value, "type", ASSISTANT_MESSAGE_EVENT_TYPES) ?? fail();

// ---------------------------------------------------------------------------------------------------------------------
// pi session events (closed structs, except the messages they carry)

/** Why pi compacts: asked for, past the threshold, or the context overflowed. */
export type CompactionReason = "manual" | "threshold" | "overflow";

/** pi's `CompactionResult`. */
export interface CompactionResult {
  summary: string;
  firstKeptEntryId: string;
  tokensBefore: number;
  details?: JsonValue;
}

export interface CompactionStartEvent {
  reason: CompactionReason;
}

export interface CompactionEndEvent {
  reason: CompactionReason;
  result?: CompactionResult;
  aborted: boolean;
  willRetry: boolean;
  errorMessage?: string;
}

export interface AutoRetryStartEvent {
  attempt: number;
  maxAttempts: number;
  delayMs: number;
  errorMessage: string;
}

export interface AutoRetryEndEvent {
  success: boolean;
  attempt: number;
  finalError?: string;
}

export interface ToolExecutionStartEvent {
  toolCallId: string;
  toolName: string;
  args?: JsonValue;
}

export interface ToolExecutionUpdateEvent {
  toolCallId: string;
  toolName: string;
  args?: JsonValue;
  partialResult?: JsonValue;
}

export interface ToolExecutionEndEvent {
  toolCallId: string;
  toolName: string;
  result?: JsonValue;
  isError: boolean;
}

export interface QueueUpdateEvent {
  steering: string[];
  followUp: string[];
}

const compactionReason = oneOf<CompactionReason>(["manual", "threshold", "overflow"]);

const compactionResult = record<CompactionResult>({
  summary: str,
  firstKeptEntryId: str,
  tokensBefore: int,
  details: optional(json),
});

export const compactionStartEvent = record<CompactionStartEvent>({ reason: compactionReason });

export const compactionEndEvent = record<CompactionEndEvent>({
  reason: compactionReason,
  result: optional(compactionResult),
  aborted: bool,
  willRetry: bool,
  errorMessage: optional(str),
});

export const autoRetryStartEvent = record<AutoRetryStartEvent>({
  attempt: int,
  maxAttempts: int,
  delayMs: int,
  errorMessage: str,
});

export const autoRetryEndEvent = record<AutoRetryEndEvent>({ success: bool, attempt: int, finalError: optional(str) });

export const messageEvent = record<{ message: AgentMessage }>({ message: agentMessage });

export const messageUpdateEvent = record<{ assistantMessageEvent: AssistantMessageEvent }>({ assistantMessageEvent });

export const toolExecutionStartEvent = record<ToolExecutionStartEvent>({
  toolCallId: str,
  toolName: str,
  args: optional(json),
});

export const toolExecutionUpdateEvent = record<ToolExecutionUpdateEvent>({
  toolCallId: str,
  toolName: str,
  args: optional(json),
  partialResult: optional(json),
});

export const toolExecutionEndEvent = record<ToolExecutionEndEvent>({
  toolCallId: str,
  toolName: str,
  result: optional(json),
  isError: withDefault(bool, false),
});

export const queueUpdateEvent = record<QueueUpdateEvent>({ steering: arrayOf(str), followUp: arrayOf(str) });

// ---------------------------------------------------------------------------------------------------------------------
// Daemon payloads

/** An error a pi extension threw. */
export interface ExtensionError {
  extensionPath: string;
  event: string;
  error: string;
}

export const extensionError = record<ExtensionError>({ extensionPath: str, event: str, error: str });

/** Output of a local slash command. */
export interface CommandOutputEvent {
  text: string;
}

export type SlashCommandSource = "builtin" | "skill" | "extension" | "prompt" | "custom" | "mcp_prompt" | "file";

export interface SlashSubcommand {
  name: string;
  description?: string;
  usage?: string;
}

export interface AvailableSlashCommand {
  name: string;
  source: SlashCommandSource;
  aliases?: string[];
  description?: string;
  input?: { hint?: string };
  subcommands?: SlashSubcommand[];
}

export const availableSlashCommand = record<AvailableSlashCommand>({
  name: str,
  source: oneOf(["builtin", "skill", "extension", "prompt", "custom", "mcp_prompt", "file"]),
  aliases: optional(arrayOf(str)),
  description: optional(str),
  input: optional(record<{ hint?: string }>({ hint: optional(str) })),
  subcommands: optional(
    arrayOf(record<SlashSubcommand>({ name: str, description: optional(str), usage: optional(str) })),
  ),
});

export type AgentSource = "bundled" | "user" | "project";
export type SubagentLifecycleStatus = "started" | "completed" | "failed" | "aborted";

export interface SubagentLifecyclePayload {
  id: string;
  agent: string;
  agentSource: AgentSource;
  status: SubagentLifecycleStatus;
  index: number;
  description?: string;
  sessionFile?: string;
  parentToolCallId?: string;
  detached?: boolean;
}

/**
 * Progress of a running subagent. `progress` is an open record; its `id` (the subagent id) is required, and the app
 * reads `status`, `description`, `toolCount`, `recentTools`, `tokens`, `resolvedModel`, `currentToolIntent`,
 * `lastIntent`, `durationMs` and `cost` when present.
 */
export interface SubagentProgressPayload {
  index: number;
  agent: string;
  agentSource: AgentSource;
  task: string;
  progress: JsonObject;
  parentToolCallId?: string;
  assignment?: string;
  sessionFile?: string;
  detached?: boolean;
}

const agentSource = oneOf<AgentSource>(["bundled", "user", "project"]);

export const subagentLifecyclePayload = record<SubagentLifecyclePayload>({
  id: str,
  agent: str,
  agentSource,
  status: oneOf(["started", "completed", "failed", "aborted"]),
  index: int,
  description: optional(str),
  sessionFile: optional(str),
  parentToolCallId: optional(str),
  detached: optional(bool),
});

export const subagentProgressPayload = record<SubagentProgressPayload>({
  index: int,
  agent: str,
  agentSource,
  task: str,
  progress: object,
  parentToolCallId: optional(str),
  assignment: optional(str),
  sessionFile: optional(str),
  detached: optional(bool),
});

export type GoalStatus = "active" | "paused" | "budget-limited" | "complete" | "dropped";

/** A tracked goal (omp's): no event sets one since omp is gone; `ThreadState.goal` stays `null`. */
export interface Goal {
  id: string;
  objective: string;
  status: GoalStatus;
  tokensUsed: number;
  timeUsedSeconds: number;
  createdAt: number;
  updatedAt: number;
  tokenBudget?: number;
}

export type TodoStatus = "pending" | "in_progress" | "completed" | "abandoned";

export interface TodoItem {
  content: string;
  status: TodoStatus;
  details?: string;
  notes?: string[];
}

export interface TodoPhase {
  name: string;
  tasks: TodoItem[];
}

export const todoPhase = record<TodoPhase>({
  name: str,
  tasks: arrayOf(
    record<TodoItem>({
      content: str,
      status: oneOf(["pending", "in_progress", "completed", "abandoned"]),
      details: optional(str),
      notes: optional(arrayOf(str)),
    }),
  ),
});

// ---------------------------------------------------------------------------------------------------------------------
// Dialogs and presentation requests of pi's extension UI (`ctx.ui`), discriminated by `method`

export type NotifyType = "info" | "warning" | "error";
export type WidgetPlacement = "aboveEditor" | "belowEditor";

export interface SelectOptionDetail {
  description?: string;
  [key: string]: unknown;
}

export type SelectionMarker = "radio" | "checkbox";

export interface SelectUiRequest {
  id: string;
  title: string;
  options: string[];
  optionDetails?: SelectOptionDetail[];
  /** Index into `options` to focus first. */
  initialIndex?: number;
  /** Marker style for the first `markableCount` options. */
  selectionMarker?: SelectionMarker;
  /** For `checkbox`: indices into `options` currently checked; authoritative. */
  checkedIndices?: number[];
  /** Leading options that get a marker; trailing ones are actions. All options when absent and `selectionMarker` set. */
  markableCount?: number;
  /** Milliseconds before the agent side gives up waiting. */
  timeout?: number;
}

export interface ConfirmUiRequest {
  id: string;
  title: string;
  message: string;
  timeout?: number;
}

export interface InputUiRequest {
  id: string;
  title: string;
  placeholder?: string;
  timeout?: number;
  secret?: boolean;
}

export interface EditorUiRequest {
  id: string;
  title: string;
  prefill?: string;
  promptStyle?: boolean;
}

export interface AskOption {
  label: string;
  description?: string;
  preview?: string;
}

/** One question of an `ask` request; hosts always offer free text besides `options`. */
export interface AskQuestion {
  id: string;
  question: string;
  options: AskOption[];
  header?: string;
  multi: boolean;
  /** Index into `options` of the recommended choice. */
  recommended?: number;
}

export interface AskUiRequest {
  id: string;
  questions: AskQuestion[];
  timeout?: number;
}

/** Answer to one `ask` question: exact option labels, plus optional free text. */
export interface AskAnswer {
  id: string;
  selectedOptions: string[];
  customInput?: string;
}

/** An HTML `<form>` dialog: the `ask` tool's form, or an extension's (`<booldeck>` cards included). */
export interface FormUiRequest {
  id: string;
  html: string;
  timeout?: number;
}

/**
 * A `form` answer: the submitted values by control `name`, as an HTML form submits them, plus a `<booldeck>` card's
 * yes (`true`) or no (`false`); a skipped card is left out.
 */
export type FormAnswerData = Record<string, string | number | boolean | string[]>;

export interface NotifyUiRequest {
  id: string;
  message: string;
  notifyType?: NotifyType;
}

export interface SetStatusUiRequest {
  id: string;
  statusKey: string;
  statusText?: string;
}

export interface SetWidgetUiRequest {
  id: string;
  widgetKey: string;
  widgetLines?: string[];
  widgetPlacement?: WidgetPlacement;
}

export interface SetTitleUiRequest {
  id: string;
  title: string;
}

export interface SetEditorTextUiRequest {
  id: string;
  text: string;
}

export interface OpenUrlUiRequest {
  id: string;
  url: string;
  launchUrl?: string;
  instructions?: string;
}

/** A request: its payload plus its `method` tag. */
export type UiRequest<M extends string, T> = T & { method: M };

/** A dialog: it waits for an answer (`thread.respond`), DMN-050. */
export type DialogRequest =
  | UiRequest<"select", SelectUiRequest>
  | UiRequest<"confirm", ConfirmUiRequest>
  | UiRequest<"input", InputUiRequest>
  | UiRequest<"editor", EditorUiRequest>
  | UiRequest<"ask", AskUiRequest>
  | UiRequest<"form", FormUiRequest>;

/** A presentation-only request: it sets state and waits for nothing (DMN-053). */
export type PresentationRequest =
  | UiRequest<"notify", NotifyUiRequest>
  | UiRequest<"setStatus", SetStatusUiRequest>
  | UiRequest<"setWidget", SetWidgetUiRequest>
  | UiRequest<"setTitle", SetTitleUiRequest>
  | UiRequest<"set_editor_text", SetEditorTextUiRequest>
  | UiRequest<"open_url", OpenUrlUiRequest>;

// An open record: kept as received, an invalid `description` included.
const selectOptionDetail: Decoder<SelectOptionDetail> = (value) =>
  isObject(value) ? (value as SelectOptionDetail) : fail();

const askOption = record<AskOption>({ label: str, description: optional(str), preview: optional(str) });

export const askQuestion = record<AskQuestion>({
  id: str,
  question: str,
  options: arrayOf(askOption),
  header: optional(str),
  multi: withDefault(bool, false),
  recommended: optional(int),
});

const notifyType = oneOf<NotifyType>(["info", "warning", "error"]);

function tagged<M extends string, T>(method: M, payload: Decoder<T>): Decoder<UiRequest<M, T>> {
  return (value) => ({ ...payload(value), method });
}

/** A decoder dispatching on `method` over `table`. */
function byMethod<R extends { method: string }>(table: { [M in R["method"]]: Decoder<Extract<R, { method: M }>> }) {
  return (value: unknown): R => {
    const method = isObject(value) ? value.method : undefined;
    return typeof method === "string" && Object.hasOwn(table, method) ? table[method as R["method"]](value) : fail();
  };
}

export const dialogRequest: Decoder<DialogRequest> = byMethod<DialogRequest>({
  select: tagged(
    "select",
    record<SelectUiRequest>({
      id: str,
      title: str,
      options: arrayOf(str),
      optionDetails: optional(arrayOf(selectOptionDetail)),
      initialIndex: optional(int),
      selectionMarker: optional(oneOf(["radio", "checkbox"])),
      checkedIndices: optional(arrayOf(int)),
      markableCount: optional(int),
      timeout: optional(int),
    }),
  ),
  confirm: tagged("confirm", record<ConfirmUiRequest>({ id: str, title: str, message: str, timeout: optional(int) })),
  input: tagged(
    "input",
    record<InputUiRequest>({
      id: str,
      title: str,
      placeholder: optional(str),
      timeout: optional(int),
      secret: optional(bool),
    }),
  ),
  editor: tagged(
    "editor",
    record<EditorUiRequest>({ id: str, title: str, prefill: optional(str), promptStyle: optional(bool) }),
  ),
  ask: tagged("ask", record<AskUiRequest>({ id: str, questions: arrayOf(askQuestion), timeout: optional(int) })),
  form: tagged("form", record<FormUiRequest>({ id: str, html: str, timeout: optional(int) })),
});

export const presentationRequest: Decoder<PresentationRequest> = byMethod<PresentationRequest>({
  notify: tagged("notify", record<NotifyUiRequest>({ id: str, message: str, notifyType: optional(notifyType) })),
  setStatus: tagged("setStatus", record<SetStatusUiRequest>({ id: str, statusKey: str, statusText: optional(str) })),
  setWidget: tagged(
    "setWidget",
    record<SetWidgetUiRequest>({
      id: str,
      widgetKey: str,
      widgetLines: optional(arrayOf(str)),
      widgetPlacement: optional(oneOf(["aboveEditor", "belowEditor"])),
    }),
  ),
  setTitle: tagged("setTitle", record<SetTitleUiRequest>({ id: str, title: str })),
  set_editor_text: tagged("set_editor_text", record<SetEditorTextUiRequest>({ id: str, text: str })),
  open_url: tagged(
    "open_url",
    record<OpenUrlUiRequest>({ id: str, url: str, launchUrl: optional(str), instructions: optional(str) }),
  ),
});
