/**
 * Visible state of one thread, produced by the reducer (ARC-006) from pi's events and the daemon's (`event.ts`) and
 * sent to late-joining clients as a snapshot (PRT-021): snake_case fields, `null` for nothing, maps as plain objects.
 */

import type { NotifyRequest, OpenFileRequest, ProcessState, SessionInfo } from "./event.ts";
import type { JsonValue } from "./json.ts";
import type {
  AgentMessage,
  AssistantMessage,
  AutoRetryEndEvent,
  AutoRetryStartEvent,
  AvailableSlashCommand,
  CommandOutputEvent,
  CompactionEndEvent,
  CompactionStartEvent,
  DialogRequest,
  ExtensionError,
  Goal,
  NotifyUiRequest,
  OpenUrlUiRequest,
  SubagentLifecyclePayload,
  SubagentProgressPayload,
  TodoPhase,
  WidgetPlacement,
} from "./wire.ts";

/** Everything a client shows about a thread. Built only by `reduce`. */
export interface ThreadState {
  /** Lifecycle of the session host (last `process` event). */
  process: ProcessState;
  /** Session bound by the last `history` event. */
  session: SessionInfo | null;
  /** `false` from pi's `agent_start` until its `agent_settled`, or until the process leaves `running`/`starting`. */
  settled: boolean;
  /** Finished messages in order: the last `history`, then every `message_end` (DMN-043). */
  transcript: TranscriptEntry[];
  /** Assistant message being rebuilt from `message_update` deltas; cleared by its `message_end`. */
  streaming: StreamingMessage | null;
  /** Tool runs in order of first appearance. */
  tools: ToolRun[];
  /** Queue chips: always pi's last `queue_update` (TST-011c). */
  queue: QueueState;
  /** Pending dialogs (`select`, `confirm`, `input`, `editor`, `ask`, `form`) in arrival order (DMN-050..052). */
  interactions: DialogRequest[];
  /** State set by presentation-only requests (DMN-053). */
  presentation: Presentation;
  /** Slash commands from the last `commands` event. */
  commands: AvailableSlashCommand[];
  /** Latest lifecycle and progress per subagent id (PRT-055). */
  subagents: Record<string, Subagent>;
  /** The session's goal (PRT-056): omp's; no event sets one since omp is gone, so it stays `null`. */
  goal: Goal | null;
  /** The todo list: the phases of the transcript's last `todo` result that committed some (PRT-057). */
  todo_phases: TodoPhase[];
  /** Noteworthy events outside the transcript, shown as inline rows (UI-043). */
  notices: Notice[];
  /** The live voice session (PRT-052): opened by `live_session`, closed by `live_end` or the host stopping. */
  live: LiveSession | null;
  /** Readable message of the failure the last live session ended on (DMN-104). */
  live_error: string | null;
  /** The last file the agent asked a window to open (`open_file` event, DMN-060); the window it names opens each
   * request once. */
  open_file: OpenFileRequest | null;
  /** The last notification the agent asked a window to show (`notify` event, DMN-125, PRT-065); the window it names
   * shows each request once. */
  notify: NotifyRequest | null;
}

/**
 * Who started a live voice session (DMN-100): the daemon's number of the connection (the `connection` of its
 * `system.hello` result, PRT-051) and that connection's `system.hello` client name.
 */
export interface LiveOwner {
  client: string;
  connection: number;
}

export type LivePhase = "connecting" | "listening" | "working" | "speaking" | "muted" | "error";
export type LiveRole = "user" | "assistant";

/** A live voice session (PRT-052). */
export interface LiveSession {
  /** The connection that started it. */
  owner: LiveOwner;
  /** The voice's phase; `null` until it reports one. */
  phase: LivePhase | null;
  /** One line per role and turn, in order of first appearance. */
  transcript: LiveLine[];
  /**
   * The transcript's length when the session started: the voice's context holds the messages before it (DMN-105),
   * so a prompt typed from there on is unknown to it.
   */
  context_end: number;
}

/** The text of one realtime turn of one speaker. */
export interface LiveLine {
  role: LiveRole;
  turn: number;
  text: string;
  /** The turn ended; later text of the turn is ignored. */
  final: boolean;
}

/** One finished transcript message. */
export interface TranscriptEntry {
  /**
   * An assistant message's id, shared by its streaming and finished forms: its pi `timestamp` (when its request
   * started), as a string. `null` for other messages.
   */
  message_id: string | null;
  message: AgentMessage;
}

/** The assistant message currently streaming. */
export interface StreamingMessage {
  message_id: string | null;
  /**
   * Content rebuilt so far from pi's `message_update` deltas. A tool-call block's arguments are complete only after
   * its `toolcall_end`; until then the block's `partialArgs` key holds the argument JSON received so far.
   */
  message: AssistantMessage;
}

/** Progress of a {@link ToolRun}. `pending` (announced before the run starts) is set by no pi event. */
export type ToolStatus = "pending" | "running" | "succeeded" | "failed";

/** One tool execution, keyed by pi's `toolCallId`. */
export interface ToolRun {
  tool_call_id: string;
  tool_name: string;
  args: JsonValue | null;
  intent: string | null;
  status: ToolStatus;
  /** Latest `tool_execution_update` partial result. */
  partial_result: JsonValue | null;
  /** A projection of the in-flight call (e.g. a diff preview); omp's, no pi event sets one, so it stays `null`. */
  preview: JsonValue | null;
  /** Final result from `tool_execution_end`. */
  result: JsonValue | null;
  /** The background job the call became (PRT-100): the `details.async` of its results, kept across
   * `tool_execution_end` and the `tool_execution_update`s that follow it. */
  background: BackgroundJob | null;
}

/** `details.async.state` of a job's result. */
export type JobState = "running" | "completed" | "failed" | "cancelled";

/** A tool call running on as a background job (PRT-100). */
export interface BackgroundJob {
  job_id: string;
  state: JobState;
  /** Text of the job's latest result: its output so far, then its final output. */
  output: string | null;
  /** `details.exitCode` of the job's latest result, once it reports one. */
  exit_code: number | null;
}

/** Queue chips, as sent by pi's `queue_update`. */
export interface QueueState {
  steering: string[];
  follow_up: string[];
  /** Leading `steering` entries the agent already took: omp's; pi does not report it, so it stays `0`. */
  live_steered: number;
}

/** State set by presentation requests of pi's extension UI (DMN-053). */
export interface Presentation {
  /** `setStatus` texts by status key; a request without text removes the key. */
  statuses: Record<string, string>;
  /** `setWidget` lines by widget key; a request without lines removes the key. */
  widgets: Record<string, Widget>;
  /** Last `setTitle`. */
  title: string | null;
  /** Last `set_editor_text`. */
  editor_text: string | null;
  /** Last `open_url`. */
  open_url: OpenUrlUiRequest | null;
  /** Every `notify`, in order. */
  notifications: NotifyUiRequest[];
}

/** Lines of one `setWidget` widget. */
export interface Widget {
  lines: string[];
  placement: WidgetPlacement | null;
}

/** What the daemon last reported about one subagent. */
export interface Subagent {
  lifecycle: SubagentLifecyclePayload | null;
  progress: SubagentProgressPayload | null;
}

/** A noteworthy event outside the transcript. */
export interface Notice {
  /** Number of transcript entries when the event arrived: the row goes after that many messages. */
  position: number;
  frame: NoticeFrame;
}

/** The events kept as {@link Notice}s; `unknown` holds an event the reducer cannot interpret (DMN-042), as received. */
export type NoticeFrame =
  | { type: "compaction_start"; data: CompactionStartEvent }
  | { type: "compaction_end"; data: CompactionEndEvent }
  | { type: "auto_retry_start"; data: AutoRetryStartEvent }
  | { type: "auto_retry_end"; data: AutoRetryEndEvent }
  | { type: "extension_error"; data: ExtensionError }
  /** Output of a local slash command, PRT-120. */
  | { type: "command_output"; data: CommandOutputEvent }
  /** An `open_url` presentation request: the agent asks the client to open a URL, PRT-120. */
  | { type: "open_url"; data: OpenUrlUiRequest }
  | { type: "unknown"; data: JsonValue };

/** A new thread: stopped, settled and empty. */
export function emptyThreadState(): ThreadState {
  return {
    process: { state: "stopped" },
    session: null,
    settled: true,
    transcript: [],
    streaming: null,
    tools: [],
    queue: { steering: [], follow_up: [], live_steered: 0 },
    interactions: [],
    presentation: {
      statuses: {},
      widgets: {},
      title: null,
      editor_text: null,
      open_url: null,
      notifications: [],
    },
    commands: [],
    subagents: {},
    goal: null,
    todo_phases: [],
    notices: [],
    live: null,
    live_error: null,
    open_file: null,
    notify: null,
  };
}
