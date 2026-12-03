/**
 * The thread reducer (ARC-006, D-04): a total, pure function from (state, event) to state over pi's session events and
 * the daemon's (`event.ts`). It never mutates its inputs and never throws on a JSON-decoded event; unchanged parts of
 * the state are shared with the previous state.
 */

import { arrayOf, type Decoder, decodeOrUndefined, Invalid, oneOf } from "./decode.ts";
import {
  liveLine,
  liveOwner,
  livePhase,
  notifyRequest,
  openFileRequest,
  processState,
  resolution,
  sessionInfo,
  type ThreadEvent,
} from "./event.ts";
import { isObject, type JsonValue, withKey, withoutKey } from "./json.ts";
import type {
  BackgroundJob,
  JobState,
  LiveLine,
  LiveSession,
  Notice,
  NoticeFrame,
  StreamingMessage,
  ThreadState,
  ToolRun,
  ToolStatus,
} from "./state.ts";
import { emptyThreadState } from "./state.ts";
import { applyStreamEvent, newStreamingMessage } from "./stream.ts";
import {
  type AgentMessage,
  agentMessage,
  autoRetryEndEvent,
  autoRetryStartEvent,
  availableSlashCommand,
  compactionEndEvent,
  compactionStartEvent,
  type DialogRequest,
  dialogRequest,
  extensionError,
  messageEvent,
  messageUpdateEvent,
  type PresentationRequest,
  presentationRequest,
  queueUpdateEvent,
  subagentLifecyclePayload,
  subagentProgressPayload,
  type TodoPhase,
  todoPhase,
  toolExecutionEndEvent,
  toolExecutionStartEvent,
  toolExecutionUpdateEvent,
} from "./wire.ts";

/** pi events the daemon does not forward, or that change no visible state. */
const IGNORED_EVENTS: Record<string, true> = {
  // `agent_end.messages` repeats the transcript the `message_end`s built (DMN-043).
  agent_end: true,
  turn_start: true,
  turn_end: true,
  entry_appended: true,
  session_info_changed: true,
  thinking_level_changed: true,
  summarization_retry_scheduled: true,
  summarization_retry_attempt_start: true,
  summarization_retry_finished: true,
  bash_execution_update: true,
};

/** pi events kept as notices, with the decoder of their payload. */
type NoticeType = "compaction_start" | "compaction_end" | "auto_retry_start" | "auto_retry_end";

const NOTICE_EVENTS: { [T in NoticeType]: Decoder<Extract<NoticeFrame, { type: T }>["data"]> } = {
  compaction_start: compactionStartEvent,
  compaction_end: compactionEndEvent,
  auto_retry_start: autoRetryStartEvent,
  auto_retry_end: autoRetryEndEvent,
};

function notice(state: ThreadState, frame: NoticeFrame): ThreadState {
  const entry: Notice = { position: state.transcript.length, frame };
  return { ...state, notices: [...state.notices, entry] };
}

/** Removes the pending dialog `id`. */
function closeInteraction(state: ThreadState, id: string): ThreadState {
  const interactions = state.interactions.filter((request) => request.id !== id);
  return interactions.length === state.interactions.length ? state : { ...state, interactions };
}

const jobState = oneOf<JobState>(["running", "completed", "failed", "cancelled"]);

/** The background job of a tool result or partial result (`{ content, details: { async: { state, jobId },
 * exitCode? } }`, PRT-100); `null` without one or with an unknown state. */
function jobFrame(result: unknown): BackgroundJob | null {
  const details = isObject(result) ? result.details : undefined;
  const frame = isObject(details) ? details.async : undefined;
  const state = isObject(frame) ? decodeOrUndefined(jobState, frame.state) : undefined;
  if (!isObject(details) || !isObject(frame) || state === undefined || typeof frame.jobId !== "string") {
    return null;
  }
  const content = isObject(result) && Array.isArray(result.content) ? result.content : [];
  const output = content
    .map((block) => (isObject(block) && block.type === "text" && typeof block.text === "string" ? block.text : ""))
    .join("");
  return {
    job_id: frame.jobId,
    state,
    output: output === "" ? null : output,
    exit_code: typeof details.exitCode === "number" && Number.isInteger(details.exitCode) ? details.exitCode : null,
  };
}

/** A job as its start result reports it: without output. */
function startedJob(job: BackgroundJob | null): BackgroundJob | null {
  return job === null ? null : { ...job, output: null };
}

/** `state` with the run `toolCallId` changed by `update`; a new run starts with `toolName` and `status`. */
function updateTool(
  state: ThreadState,
  toolCallId: string,
  toolName: string,
  status: ToolStatus,
  update: (run: ToolRun) => ToolRun,
): ThreadState {
  const index = state.tools.findIndex((run) => run.tool_call_id === toolCallId);
  const existing = state.tools[index];
  if (existing !== undefined) {
    const tools = [...state.tools];
    tools[index] = update(existing);
    return { ...state, tools };
  }
  const run: ToolRun = {
    tool_call_id: toolCallId,
    tool_name: toolName,
    args: null,
    intent: null,
    status,
    partial_result: null,
    preview: null,
    result: null,
    background: null,
  };
  return { ...state, tools: [...state.tools, update(run)] };
}

function applyPresentation(state: ThreadState, request: PresentationRequest): ThreadState {
  const presentation = state.presentation;
  switch (request.method) {
    case "notify": {
      const { method: _method, ...notify } = request;
      return { ...state, presentation: { ...presentation, notifications: [...presentation.notifications, notify] } };
    }
    case "setStatus": {
      const statuses =
        request.statusText === undefined
          ? withoutKey(presentation.statuses, request.statusKey)
          : withKey(presentation.statuses, request.statusKey, request.statusText);
      return { ...state, presentation: { ...presentation, statuses } };
    }
    case "setWidget": {
      const widgets =
        request.widgetLines === undefined
          ? withoutKey(presentation.widgets, request.widgetKey)
          : withKey(presentation.widgets, request.widgetKey, {
              lines: request.widgetLines,
              placement: request.widgetPlacement ?? null,
            });
      return { ...state, presentation: { ...presentation, widgets } };
    }
    case "setTitle":
      return { ...state, presentation: { ...presentation, title: request.title } };
    case "set_editor_text":
      return { ...state, presentation: { ...presentation, editor_text: request.text } };
    case "open_url": {
      const { method: _method, ...open } = request;
      return notice({ ...state, presentation: { ...presentation, open_url: open } }, { type: "open_url", data: open });
    }
  }
}

/** The id of an assistant message: its `timestamp`, shared by `message_start`, the updates and `message_end`. */
function assistantId(message: AgentMessage): string | null {
  return message.role === "assistant" && typeof message.timestamp === "number" ? String(message.timestamp) : null;
}

function applyMessageUpdate(state: ThreadState, event: Record<string, unknown>): ThreadState {
  const { assistantMessageEvent: update } = messageUpdateEvent(event);
  if (update.type === "start" || update.type === "done" || update.type === "error") {
    return state;
  }
  const current: StreamingMessage = state.streaming ?? newStreamingMessage(null);
  const next = applyStreamEvent(current, update);
  return next === state.streaming ? state : { ...state, streaming: next };
}

function endMessage(state: ThreadState, event: Record<string, unknown>): ThreadState {
  const { message } = messageEvent(event);
  const assistant = message.role === "assistant";
  // The finished form of the streaming reply keeps its id; a reply nobody streamed takes its own.
  const id = assistant ? (state.streaming?.message_id ?? assistantId(message)) : null;
  const todo_phases = committedTodoPhases(message) ?? state.todo_phases;
  return {
    ...state,
    transcript: [...state.transcript, { message_id: id, message }],
    todo_phases,
    // Messages injected mid-stream (an extension's) end without ending the streaming reply.
    streaming: assistant ? null : state.streaming,
  };
}

/**
 * The phases a successful, state-changing `todo` result committed (`details.phases`, omp's `todo` tool's shape):
 * `undefined` for other messages, failed calls, `view` reads and phases that do not decode. A task's legacy `blocked`
 * status reads as `pending`.
 */
function committedTodoPhases(message: AgentMessage): TodoPhase[] | undefined {
  if (message.role !== "toolResult" || message.toolName !== "todo" || message.isError === true) {
    return undefined;
  }
  const details = message.details;
  if (!isObject(details) || details.op === "view") {
    return undefined;
  }
  return decodeOrUndefined(arrayOf(todoPhase), withoutBlocked(details.phases));
}

/** `phases` with every task's legacy `blocked` status as `pending`; anything else as is. */
function withoutBlocked(phases: unknown): unknown {
  if (!Array.isArray(phases)) return phases;
  return phases.map((phase) => {
    if (!isObject(phase) || !Array.isArray(phase.tasks)) return phase;
    const tasks = phase.tasks.map((task) =>
      isObject(task) && task.status === "blocked" ? { ...task, status: "pending" } : task,
    );
    return { ...phase, tasks };
  });
}

/** Applies a pi event of known `type`; throws {@link Invalid} when it does not decode. */
function applyPiEvent(state: ThreadState, type: string, event: Record<string, unknown>): ThreadState {
  switch (type) {
    case "agent_start":
      return { ...state, settled: false };
    case "agent_settled":
      return { ...state, settled: true };
    case "message_start": {
      const { message } = messageEvent(event);
      return message.role === "assistant"
        ? { ...state, streaming: { message_id: assistantId(message), message } }
        : state;
    }
    case "message_update":
      return applyMessageUpdate(state, event);
    case "message_end":
      return endMessage(state, event);
    case "tool_execution_start": {
      const start = toolExecutionStartEvent(event);
      return updateTool(state, start.toolCallId, start.toolName, "running", (run) => ({
        ...run,
        status: "running",
        args: start.args ?? null,
      }));
    }
    case "tool_execution_update": {
      const update = toolExecutionUpdateEvent(event);
      return updateTool(state, update.toolCallId, update.toolName, "running", (run) => ({
        ...run,
        args: update.args ?? run.args,
        partial_result: update.partialResult ?? null,
        background: jobFrame(update.partialResult) ?? run.background,
      }));
    }
    case "tool_execution_end": {
      const end = toolExecutionEndEvent(event);
      return updateTool(state, end.toolCallId, end.toolName, "running", (run) => ({
        ...run,
        result: end.result ?? null,
        status: end.isError ? "failed" : "succeeded",
        // The start result of a background job: its text is the tool's notice to the model, not the job's output;
        // later updates, which may have come first, are newer.
        background: run.background ?? startedJob(jobFrame(end.result)),
      }));
    }
    case "queue_update": {
      const queue = queueUpdateEvent(event);
      return { ...state, queue: { steering: queue.steering, follow_up: queue.followUp, live_steered: 0 } };
    }
  }
  if (Object.hasOwn(NOTICE_EVENTS, type)) {
    const noticeType = type as NoticeType;
    // The cast pairs `noticeType` with the payload its own decoder produced.
    return notice(state, { type: noticeType, data: NOTICE_EVENTS[noticeType](event) } as NoticeFrame);
  }
  if (Object.hasOwn(IGNORED_EVENTS, type)) {
    return state;
  }
  throw new Invalid("unknown pi event");
}

function applyPi(state: ThreadState, event: unknown): ThreadState {
  const type = isObject(event) ? event.type : undefined;
  if (isObject(event) && typeof type === "string") {
    try {
      return applyPiEvent(state, type, event);
    } catch (error) {
      if (!(error instanceof Invalid)) {
        throw error;
      }
    }
  }
  // An event the reducer cannot interpret is shown as such (DMN-042).
  return notice(state, { type: "unknown", data: event as JsonValue });
}

/**
 * Applies one event. Events that do not change the visible state return `state` itself; an event that is not a valid
 * `ThreadEvent` is ignored the same way.
 */
export function reduce(state: ThreadState, event: ThreadEvent): ThreadState {
  const value: unknown = event;
  if (!isObject(value)) {
    return state;
  }
  switch (value.kind) {
    case "pi":
      return value.event === undefined ? state : applyPi(state, value.event);
    case "history": {
      const session = decodeOrUndefined(sessionInfo, value.session);
      const messages = decodeOrUndefined(arrayOf(agentMessage), value.messages);
      if (session === undefined || messages === undefined) {
        return state;
      }
      return {
        ...state,
        session,
        transcript: messages.map((message) => ({ message_id: assistantId(message), message })),
        // The restored branch has its own list.
        todo_phases:
          messages.reduceRight<TodoPhase[] | undefined>(
            (found, message) => found ?? committedTodoPhases(message),
            undefined,
          ) ?? [],
        streaming: null,
        // A navigation shows another branch: the runs of calls it does not hold go, unless they still run.
        tools: keptRuns(state.tools, messages),
        // Their positions referred to the replaced transcript; a command's output and the URLs the agent opened stay
        // (a restart resumes the same transcript), at most after its last message.
        notices: state.notices
          .filter(({ frame }) => frame.type === "command_output" || frame.type === "open_url")
          .map((kept) => ({ ...kept, position: Math.min(kept.position, messages.length) })),
      };
    }
    case "process": {
      const process = decodeOrUndefined(processState, value.state);
      if (process === undefined) {
        return state;
      }
      if (process.state === "running" || process.state === "starting") {
        return { ...state, process };
      }
      // Nothing can answer, settle or finish streaming without a process (DMN-035); a live session ends with it
      // (DMN-103).
      return { ...state, process, settled: true, interactions: [], streaming: null, live: null };
    }
    case "interaction": {
      const request: DialogRequest | undefined = decodeOrUndefined(dialogRequest, value.request);
      return request === undefined ? state : { ...state, interactions: [...state.interactions, request] };
    }
    case "interaction_resolved":
      return typeof value.id === "string" && decodeOrUndefined(resolution, value.resolution) !== undefined
        ? closeInteraction(state, value.id)
        : state;
    case "interaction_cancelled":
      return typeof value.id === "string" ? closeInteraction(state, value.id) : state;
    case "presentation": {
      const request = decodeOrUndefined(presentationRequest, value.request);
      return request === undefined ? state : applyPresentation(state, request);
    }
    case "commands": {
      const commands = decodeOrUndefined(arrayOf(availableSlashCommand), value.commands);
      return commands === undefined ? state : { ...state, commands };
    }
    case "subagent_lifecycle": {
      const payload = decodeOrUndefined(subagentLifecyclePayload, value.payload);
      if (payload === undefined) {
        return state;
      }
      const progress = Object.hasOwn(state.subagents, payload.id)
        ? (state.subagents[payload.id]?.progress ?? null)
        : null;
      return { ...state, subagents: withKey(state.subagents, payload.id, { lifecycle: payload, progress }) };
    }
    case "subagent_progress": {
      const payload = decodeOrUndefined(subagentProgressPayload, value.payload);
      // The subagent id lives in the raw progress record.
      const id = payload?.progress.id;
      if (payload === undefined || typeof id !== "string") {
        return state;
      }
      const lifecycle = Object.hasOwn(state.subagents, id) ? (state.subagents[id]?.lifecycle ?? null) : null;
      return { ...state, subagents: withKey(state.subagents, id, { lifecycle, progress: payload }) };
    }
    case "extension_error": {
      const error = decodeOrUndefined(extensionError, value.error);
      return error === undefined ? state : notice(state, { type: "extension_error", data: error });
    }
    case "command_output":
      return typeof value.text === "string"
        ? notice(state, { type: "command_output", data: { text: value.text } })
        : state;
    case "open_file": {
      const request = decodeOrUndefined(openFileRequest, value);
      return request === undefined ? state : { ...state, open_file: request };
    }
    case "notify": {
      const request = decodeOrUndefined(notifyRequest, value);
      return request === undefined ? state : { ...state, notify: request };
    }
    case "live_session": {
      if (value.owner === null) return { ...state, live: null };
      const owner = decodeOrUndefined(liveOwner, value.owner);
      return owner === undefined
        ? state
        : {
            ...state,
            live: { owner, phase: null, transcript: [], context_end: state.transcript.length },
            live_error: null,
          };
    }
    case "live_phase": {
      const phase = decodeOrUndefined(livePhase, value.phase);
      return phase === undefined || state.live === null ? state : { ...state, live: { ...state.live, phase } };
    }
    case "live_transcript": {
      const line = decodeOrUndefined(liveLine, value);
      if (line === undefined || state.live === null) return state;
      const { role, turn, text, final } = line;
      const live = liveTranscript(state.live, { role, turn, text, final });
      return live === state.live ? state : { ...state, live };
    }
    case "live_end":
      return { ...state, live: null, live_error: typeof value.error === "string" ? value.error : null };
    case "unknown":
      return value.raw === undefined ? state : notice(state, { type: "unknown", data: value.raw as JsonValue });
    default:
      return state;
  }
}

/** The runs of `tools` whose call is in `messages` or that still run. */
function keptRuns(tools: ToolRun[], messages: readonly AgentMessage[]): ToolRun[] {
  const calls = new Set<string>();
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    for (const block of message.content ?? []) {
      if (block.type === "toolCall" && block.id !== undefined) calls.add(block.id);
    }
  }
  const kept = tools.filter((run) => run.status === "running" || calls.has(run.tool_call_id));
  return kept.length === tools.length ? tools : kept;
}

/** One line per role and turn; a later event replaces its text until the final one (PRT-052). */
function liveTranscript(live: LiveSession, line: LiveLine): LiveSession {
  const index = live.transcript.findIndex((known) => known.role === line.role && known.turn === line.turn);
  if (index === -1) return { ...live, transcript: [...live.transcript, line] };
  if (live.transcript[index]?.final === true) return live;
  return { ...live, transcript: live.transcript.with(index, line) };
}

/** Applies `events` in order to a fresh state. */
export function replay(events: Iterable<ThreadEvent>): ThreadState {
  let state = emptyThreadState();
  for (const event of events) {
    state = reduce(state, event);
  }
  return state;
}
