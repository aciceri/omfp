/**
 * Inputs of the thread reducer: everything that changes a thread's visible state, in the order the daemon applies
 * them (ARC-006). Two families:
 *
 * - `pi`: the original name on the v1 wire of an agent event. See activity.ts for the shared decoder.
 * - Daemon events: the process lifecycle, the transcript on start (`history`), dialogs and presentation requests of
 *   pi's extension UI (`ctx.ui`), the slash commands and the host tools' requests (`open_file`, `notify`).
 */

import { bool, type Decoder, fail, i32, int, oneOf, optional, record, str } from "./decode.ts";
import { isObject, type JsonValue } from "./json.ts";
import type {
  AgentMessage,
  AvailableSlashCommand,
  DialogRequest,
  ExtensionError,
  PresentationRequest,
} from "./wire.ts";

/** Lifecycle of the agent host behind a thread (02-daemon, "Process states"). */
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
 * A file the agent asked to open with `agents.open_file` (DMN-060): the window on connection `connection`
 * (the `connection` of its `system.hello` result), the one the user last used on the thread, opens `path` (as
 * the agent wrote it) at `line`, as a click on the path does. `id` tells one request from the next.
 */
export interface OpenFileRequest {
  id: string;
  connection: number;
  path: string;
  line: number | null;
}

/**
 * A notification the agent sends the user with `agents.notify` (DMN-125): the window on connection
 * `connection` (PRT-065), the one the user last used on the thread, shows `title` and `body` as a notice about the
 * thread (UI-215). `id` tells one request from the next.
 */
export interface NotifyRequest {
  id: string;
  connection: number;
  title: string;
  body: string;
}

/** The legacy v1 name of a harness activity. */
export type PiEvent = import("./activity.ts").AgentEvent;

/** One input of the thread reducer, discriminated by `kind`. */
export type ThreadEvent =
  /** The v1 envelope for all harnesses. */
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
  /** A pi extension threw. */
  | { kind: "extension_error"; error: ExtensionError }
  /** Output of a local slash command, shown as a card (PRT-120). */
  | { kind: "command_output"; text: string }
  /** The daemon asks one window to open a file for the agent (DMN-060). */
  | ({ kind: "open_file" } & OpenFileRequest)
  /** The daemon asks one window to notify the user for the agent (DMN-125). */
  | ({ kind: "notify" } & NotifyRequest)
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
