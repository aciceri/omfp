/**
 * Inputs of the thread reducer: everything that changes a thread's visible state, in the order the daemon applies
 * them (ARC-006, DMN-040). Two families:
 *
 * - `pi`: one of pi's session events (`AgentSessionEvent` of `@earendil-works/pi-coding-agent`), only the kinds the
 *   UI reads ({@link PiEvent}). The daemon strips the duplicated payloads of `message_update` (see
 *   {@link AssistantMessageEvent}); the reducer also accepts them unstripped.
 * - Daemon events: the process lifecycle, the transcript on start (`history`), dialogs and presentation requests of
 *   pi's extension UI (`ctx.ui`), subagents, the slash commands, the host tools' requests (`open_file`, `notify`), and
 *   the thread's live voice session (`live_*`, PRT-052).
 */

import { bool, type Decoder, fail, i32, int, oneOf, optional, record, str } from "./decode.ts";
import { isObject, type JsonValue } from "./json.ts";
import type { LiveLine, LiveOwner, LivePhase } from "./state.ts";
import type {
  AgentMessage,
  AssistantMessageEvent,
  AvailableSlashCommand,
  CompactionReason,
  CompactionResult,
  DialogRequest,
  ExtensionError,
  PresentationRequest,
  SubagentLifecyclePayload,
  SubagentProgressPayload,
} from "./wire.ts";

/** Lifecycle of the pi session host behind a thread (02-daemon, "Process states"). */
export type ProcessState =
  | { state: "stopped" }
  | { state: "starting" }
  | { state: "running" }
  /** Exited unexpectedly or failed to start (DMN-035). `stderr_tail` (last lines of stderr) is left out when empty. */
  | { state: "failed"; message: string; exit_code?: number; stderr_tail?: string };

/** The pi session a thread is bound to. */
export interface SessionInfo {
  session_id: string;
  session_file?: string;
  /** `true` when an existing session was resumed rather than created. */
  resumed: boolean;
}

/** Who answered an interactive request (DMN-051): a connected client, by its `system.hello` name. */
export interface Resolution {
  by: "client";
  client: string;
}

/**
 * A file the agent asked to open with the `omfp_open_file` host tool (DMN-060): the window on connection `connection`
 * (the `connection` of its `system.hello` result, PRT-051), the one the user last used on the thread, opens `path` (as
 * the agent wrote it) at `line`, as a click on the path does. `id` tells one request from the next.
 */
export interface OpenFileRequest {
  id: string;
  connection: number;
  path: string;
  line: number | null;
}

/**
 * A notification the agent sends the user with the `omfp_notify` host tool (DMN-125): the window on connection
 * `connection` (PRT-051), the one the user last used on the thread, shows `title` and `body` as a notice about the
 * thread (UI-215). `id` tells one request from the next.
 */
export interface NotifyRequest {
  id: string;
  connection: number;
  title: string;
  body: string;
}

/** The tool events of a call: `parentToolCallId` marks a call another tool made (the daemon drops those). */
interface ToolEventBase {
  toolCallId: string;
  toolName: string;
  parentToolCallId?: string;
}

/**
 * The pi session events the reducer reads, as pi emits them (pi-coding-agent 1.7.0, `AgentSessionEvent`). The daemon
 * forwards no other kind (`agent_end`, `turn_*`, `entry_appended`, `session_info_changed`, `thinking_level_changed`,
 * `summarization_retry_*`, `bash_execution_update`); the reducer ignores any other kind it receives.
 */
export type PiEvent =
  | { type: "agent_start" }
  /** pi will not continue on its own: retries and queued follow-ups are done. */
  | { type: "agent_settled"; aborted: boolean }
  | { type: "message_start"; message: AgentMessage }
  /** `message` (pi's partial message) is optional: the daemon strips it, the reducer rebuilds from the deltas. */
  | { type: "message_update"; assistantMessageEvent: AssistantMessageEvent; message?: AgentMessage }
  | { type: "message_end"; message: AgentMessage }
  | ({ type: "tool_execution_start"; args?: JsonValue } & ToolEventBase)
  | ({ type: "tool_execution_update"; args?: JsonValue; partialResult?: JsonValue } & ToolEventBase)
  | ({ type: "tool_execution_end"; result?: JsonValue; isError: boolean; durationMs?: number } & ToolEventBase)
  | { type: "queue_update"; steering: string[]; followUp: string[] }
  | { type: "compaction_start"; reason: CompactionReason }
  | {
      type: "compaction_end";
      reason: CompactionReason;
      result?: CompactionResult;
      aborted: boolean;
      willRetry: boolean;
      errorMessage?: string;
    }
  | { type: "auto_retry_start"; attempt: number; maxAttempts: number; delayMs: number; errorMessage: string }
  | { type: "auto_retry_end"; success: boolean; attempt: number; finalError?: string };

/** One input of the thread reducer, discriminated by `kind`. */
export type ThreadEvent =
  /** One of pi's session events. */
  | { kind: "pi"; event: PiEvent }
  /**
   * The transcript of the session right after its host started (DMN-032), or read from its newest session file before
   * it starts: pi's messages of the active branch, without `system` messages. Replaces the transcript.
   */
  | { kind: "history"; session: SessionInfo; messages: AgentMessage[] }
  /** Host lifecycle change. */
  | { kind: "process"; state: ProcessState }
  /** pi's extension UI (`ctx.ui`) opened a dialog; it waits for `thread.respond` (DMN-050). */
  | { kind: "interaction"; request: DialogRequest }
  /** The daemon forwarded an answer to the dialog `id` (DMN-051). */
  | { kind: "interaction_resolved"; id: string; resolution: Resolution }
  /** The agent side withdrew the dialog `id` (its timeout ran out, or its tool was aborted). */
  | { kind: "interaction_cancelled"; id: string }
  /** pi's extension UI set presentation-only state (`notify`, `setStatus`, `setWidget`, `setTitle`, …), DMN-053. */
  | { kind: "presentation"; request: PresentationRequest }
  /** The thread's slash commands changed (UI-060). */
  | { kind: "commands"; commands: AvailableSlashCommand[] }
  /** A subagent started or finished (PRT-055). */
  | { kind: "subagent_lifecycle"; payload: SubagentLifecyclePayload }
  /** A running subagent's progress (PRT-055). */
  | { kind: "subagent_progress"; payload: SubagentProgressPayload }
  /** A pi extension threw. */
  | { kind: "extension_error"; error: ExtensionError }
  /** Output of a local slash command, shown as a card (PRT-120). */
  | { kind: "command_output"; text: string }
  /** The daemon asks one window to open a file for the agent (DMN-060). */
  | ({ kind: "open_file" } & OpenFileRequest)
  /** The daemon asks one window to notify the user for the agent (DMN-125). */
  | ({ kind: "notify" } & NotifyRequest)
  /** A live voice session opened for `owner`, or closed (`null`) (PRT-052, DMN-100). */
  | { kind: "live_session"; owner: LiveOwner | null }
  /** The live voice's phase changed. */
  | { kind: "live_phase"; phase: LivePhase }
  /** The latest text of one realtime turn (`final` once the turn ended). */
  | ({ kind: "live_transcript" } & LiveLine)
  /** The live session ended, on `error` (readable, DMN-104) when it failed. */
  | { kind: "live_end"; error?: string }
  /** Something the daemon could not interpret (DMN-042), as received. */
  | { kind: "unknown"; raw: JsonValue };

const failed = record<{ message: string; exit_code?: number; stderr_tail?: string }>({
  message: str,
  exit_code: optional(i32),
  stderr_tail: optional(str),
});

export const processState: Decoder<ProcessState> = (value) => {
  const state = isObject(value) ? value.state : undefined;
  switch (state) {
    case "stopped":
    case "starting":
    case "running":
      return { state };
    case "failed": {
      const { stderr_tail, ...rest } = failed(value);
      return stderr_tail === undefined || stderr_tail === "" ? { state, ...rest } : { state, ...rest, stderr_tail };
    }
    default:
      return fail();
  }
};

export const sessionInfo = record<SessionInfo>({ session_id: str, session_file: optional(str), resumed: bool });

export const resolution = record<Resolution>({ by: oneOf(["client"]), client: str });

/** A `u64`: a connection number, a line. */
const u64: Decoder<number> = (value) => {
  const decoded = int(value);
  return decoded >= 0 ? decoded : fail();
};

const openFileFields = record<{ id: string; connection: number; path: string; line?: number }>({
  id: str,
  connection: u64,
  path: str,
  line: optional(u64),
});

/** An `open_file` event's request; a missing `line` is `null`. */
export const openFileRequest: Decoder<OpenFileRequest> = (value) => {
  const { id, connection, path, line } = openFileFields(value);
  return { id, connection, path, line: line ?? null };
};

/** A `notify` event's request (PRT-065). */
export const notifyRequest = record<NotifyRequest>({ id: str, connection: u64, title: str, body: str });

export const liveOwner = record<LiveOwner>({ client: str, connection: u64 });

export const livePhase = oneOf<LivePhase>(["connecting", "listening", "working", "speaking", "muted", "error"]);

export const liveLine = record<LiveLine>({ role: oneOf(["user", "assistant"]), turn: u64, text: str, final: bool });
