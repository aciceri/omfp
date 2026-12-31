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
  NotifyUiRequest,
  OpenUrlUiRequest,
  TodoPhase,
  WidgetPlacement,
} from "./wire.ts";

/** Everything a client shows about a thread. Built only by `reduce`; read-only for all, a new value for every change. */
export interface ThreadState {
  /** Lifecycle of the session host (last `process` event). */
  readonly process: ProcessState;
  /** Session bound by the last `history` event. */
  readonly session: SessionInfo | null;
  /** `false` from pi's `agent_start` until its `agent_settled`, or until the process leaves `running`/`starting`. */
  readonly settled: boolean;
  /** Finished messages in order: the last `history`, then every `message_end` (DMN-043). */
  readonly transcript: readonly TranscriptEntry[];
  /** Assistant message being rebuilt from `message_update` deltas; cleared by its `message_end`. */
  readonly streaming: StreamingMessage | null;
  /** Tool runs in order of first appearance. */
  readonly tools: readonly ToolRun[];
  /** Queue chips: always pi's last `queue_update` (TST-011c). */
  readonly queue: QueueState;
  /** Pending dialogs (`select`, `confirm`, `input`, `editor`, `ask`, `form`) in arrival order (DMN-050..052). */
  readonly interactions: readonly DialogRequest[];
  /** State set by presentation-only requests (DMN-053). */
  readonly presentation: Presentation;
  /** Slash commands from the last `commands` event. */
  readonly commands: readonly AvailableSlashCommand[];
  /** The todo list: the phases of the transcript's last `todo` result that committed some (PRT-057). */
  readonly todo_phases: readonly TodoPhase[];
  /** Noteworthy events outside the transcript, shown as inline rows (UI-043). */
  readonly notices: readonly Notice[];
  /** The last file the agent asked a window to open (`open_file` event, DMN-060); the window it names opens each
   * request once. */
  readonly open_file: OpenFileRequest | null;
  /** The last notification the agent asked a window to show (`notify` event, DMN-125, PRT-065); the window it names
   * shows each request once. */
  readonly notify: NotifyRequest | null;
}

/** One finished transcript message. */
export interface TranscriptEntry {
  /**
   * An assistant message's id, shared by its streaming and finished forms: its pi `timestamp` (when its request
   * started), as a string. `null` for other messages.
   */
  readonly message_id: string | null;
  readonly message: AgentMessage;
}

/** The assistant message currently streaming. */
export interface StreamingMessage {
  readonly message_id: string | null;
  /**
   * Content rebuilt so far from pi's `message_update` deltas. A tool-call block's arguments are complete only after
   * its `toolcall_end`; until then the block's `partialArgs` key holds the argument JSON received so far.
   */
  readonly message: AssistantMessage;
}

/** Progress of a {@link ToolRun}. `pending` (announced before the run starts) is set by no pi event. */
export type ToolStatus = "pending" | "running" | "succeeded" | "failed" | "interrupted";

/** One tool execution, keyed by pi's `toolCallId`. */
export interface ToolRun {
  readonly tool_call_id: string;
  readonly tool_name: string;
  readonly args: JsonValue | null;
  readonly intent: string | null;
  readonly status: ToolStatus;
  /** Latest `tool_execution_update` partial result. */
  readonly partial_result: JsonValue | null;
  /** The latest in-flight edit diff or error from a `tool_execution_update` (UI-055), cleared on completion. */
  readonly preview: JsonValue | null;
  /** Final result from `tool_execution_end`. */
  readonly result: JsonValue | null;
  /** The background job the call became (PRT-100): the `details.async` of its results, kept across
   * `tool_execution_end` and the `tool_execution_update`s that follow it. */
  readonly background: BackgroundJob | null;
  /**
   * The call that made this one (`parentToolCallId`, PRT-454): a tool calling tools, e.g. a `codemode` script. Absent
   * for a call of the model.
   */
  readonly parent_tool_call_id?: string;
}

/** `details.async.state` of a job's result. */
export type JobState = "running" | "completed" | "failed" | "cancelled";

/** A tool call running on as a background job (PRT-100). */
export interface BackgroundJob {
  readonly job_id: string;
  readonly state: JobState;
  /** Text of the job's latest result: its output so far, then its final output. */
  readonly output: string | null;
  /** `details.exitCode` of the job's latest result, once it reports one. */
  readonly exit_code: number | null;
}

/** Queue chips, as sent by pi's `queue_update`. */
export interface QueueState {
  readonly steering: readonly string[];
  readonly follow_up: readonly string[];
}

/** State set by presentation requests of pi's extension UI (DMN-053). */
export interface Presentation {
  /** `setStatus` texts by status key; a request without text removes the key. */
  readonly statuses: Readonly<Record<string, string>>;
  /** `setWidget` lines by widget key; a request without lines removes the key. */
  readonly widgets: Readonly<Record<string, Widget>>;
  /** Last `setTitle`. */
  readonly title: string | null;
  /** Last `set_editor_text`. */
  readonly editor_text: string | null;
  /** Last `open_url`. */
  readonly open_url: OpenUrlUiRequest | null;
  /** Every `notify`, in order. */
  readonly notifications: readonly NotifyUiRequest[];
}

/** Lines of one `setWidget` widget. */
export interface Widget {
  readonly lines: readonly string[];
  readonly placement: WidgetPlacement | null;
}

/** A noteworthy event outside the transcript. */
export interface Notice {
  /** Number of transcript entries when the event arrived: the row goes after that many messages. */
  readonly position: number;
  readonly frame: NoticeFrame;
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
    queue: { steering: [], follow_up: [] },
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
    todo_phases: [],
    notices: [],
    open_file: null,
    notify: null,
  };
}
