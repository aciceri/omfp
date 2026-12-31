/**
 * The thread reducer (ARC-006, D-04): a total, pure function from (state, event) to state over agent activity and
 * the daemon's (`event.ts`). It never mutates its inputs and never throws on a JSON-decoded event; unchanged parts of
 * the state are shared with the previous state.
 */

import { type AgentEvent, agentEvent } from "./activity.ts";
import { arrayOf, decodeOrUndefined, oneOf } from "./decode.ts";
import { notifyRequest, openFileRequest, processState, resolution, sessionInfo, type ThreadEvent } from "./event.ts";
import { isObject, type JsonValue, withKey, withoutKey } from "./json.ts";
import type {
  BackgroundJob,
  JobState,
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
  assistantContent,
  availableSlashCommand,
  type DialogRequest,
  dialogRequest,
  extensionError,
  type PresentationRequest,
  presentationRequest,
  type TodoPhase,
  todoPhase,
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

/** A pi edit's preview is keyed by the original path, not the file path a URI resolved to (UI-055). */
function editPreview(result: JsonValue | undefined, args: JsonValue | null): JsonValue | null {
  const details = isObject(result) ? result.details : undefined;
  const preview = isObject(details) ? details.editPreview : undefined;
  if (!isObject(preview) || !isObject(args) || typeof args.path !== "string") return null;
  const { diff, error } = preview;
  const path = args.path;
  if (typeof error === "string") return { files: [{ path, error }] };
  return typeof diff === "string" ? { files: [{ path, diff, format: "pi" }] } : null;
}

/** A job as its start result reports it: without output. */
function startedJob(job: BackgroundJob | null): BackgroundJob | null {
  return job === null ? null : { ...job, output: null };
}

/**
 * `state` with the run `toolCallId` changed by `update`; a new run starts with `toolName`, `status` and the call that
 * made it, `parent` (PRT-454).
 */
function updateTool(
  state: ThreadState,
  toolCallId: string,
  toolName: string,
  parent: string | undefined,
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
    ...(parent === undefined ? {} : { parent_tool_call_id: parent }),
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

function applyMessageUpdate(
  state: ThreadState,
  { assistantMessageEvent: update }: Extract<AgentEvent, { type: "message_update" }>,
): ThreadState {
  if (update.type === "start" || update.type === "done" || update.type === "error") {
    return state;
  }
  const current: StreamingMessage = state.streaming ?? newStreamingMessage(null);
  const next = applyStreamEvent(current, update);
  return next === state.streaming ? state : { ...state, streaming: next };
}

function endMessage(state: ThreadState, { message }: Extract<AgentEvent, { type: "message_end" }>): ThreadState {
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

/** Every harness uses this one fold. Both persistence and presentation use checked activity (ARC-013). */
export function applyActivity(state: ThreadState, event: AgentEvent): ThreadState {
  switch (event.type) {
    case "agent_start":
      return { ...state, settled: false };
    case "agent_settled":
      return { ...state, settled: true, tools: stopTools(state.tools, false) };
    case "message_start": {
      const { message } = event;
      return message.role === "assistant"
        ? { ...state, streaming: { message_id: assistantId(message), message } }
        : state;
    }
    case "message_update":
      return applyMessageUpdate(state, event);
    case "message_end":
      return endMessage(state, event);
    case "tool_execution_start": {
      const start = event;
      return updateTool(state, start.toolCallId, start.toolName, start.parentToolCallId, "running", (run) => ({
        ...run,
        status: "running",
        args: start.args ?? null,
      }));
    }
    case "tool_execution_update": {
      const update = event;
      return updateTool(state, update.toolCallId, update.toolName, update.parentToolCallId, "running", (run) => {
        const args = update.args ?? run.args;
        const preview = run.tool_name === "edit" ? editPreview(update.partialResult, args) : null;
        if (preview !== null) {
          return run.status === "running" || run.status === "pending" ? { ...run, args, preview } : run;
        }
        return {
          ...run,
          args,
          partial_result: update.partialResult ?? null,
          background: jobFrame(update.partialResult) ?? run.background,
        };
      });
    }
    case "tool_execution_end": {
      const end = event;
      return updateTool(state, end.toolCallId, end.toolName, end.parentToolCallId, "running", (run) => ({
        ...run,
        result: end.result ?? null,
        preview: null,
        status: end.isError ? "failed" : "succeeded",
        // The start result of a background job: its text is the tool's notice to the model, not the job's output;
        // later updates, which may have come first, are newer.
        background: run.background ?? startedJob(jobFrame(end.result)),
      }));
    }
    case "queue_update": {
      const queue = event;
      return { ...state, queue: { steering: queue.steering, follow_up: queue.followUp } };
    }
    case "compaction_start": {
      const { type, ...data } = event;
      return notice(state, { type, data });
    }
    case "compaction_end": {
      const { type, ...data } = event;
      return notice(state, { type, data });
    }
    case "auto_retry_start": {
      const { type, ...data } = event;
      return notice(state, { type, data });
    }
    case "auto_retry_end": {
      const { type, ...data } = event;
      return notice(state, { type, data });
    }
  }
}
function applyWireActivity(state: ThreadState, event: unknown): ThreadState {
  if (isObject(event) && typeof event.type === "string" && Object.hasOwn(IGNORED_EVENTS, event.type)) return state;
  const parsed = decodeOrUndefined(agentEvent, event);
  if (parsed !== undefined) return applyActivity(state, parsed);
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
      return value.event === undefined ? state : applyWireActivity(state, value.event);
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
      // Nothing can answer, settle or finish streaming without a process (DMN-035).
      return {
        ...state,
        process,
        settled: true,
        interactions: [],
        streaming: null,
        tools: stopTools(state.tools, true),
      };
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
    case "unknown":
      return value.raw === undefined ? state : notice(state, { type: "unknown", data: value.raw as JsonValue });
    default:
      return state;
  }
}

/** Ends in-flight tool runs as interrupted, and (when the process stops) cancels running background jobs (DMN-035). */
function stopTools(tools: readonly ToolRun[], cancelBackground: boolean): readonly ToolRun[] {
  let changed = false;
  const next = tools.map((run) => {
    const interrupt = run.status === "running" || run.status === "pending";
    const background =
      cancelBackground && run.background?.state === "running"
        ? { ...run.background, state: "cancelled" as const }
        : undefined;
    if (!interrupt && background === undefined) {
      return run;
    }
    changed = true;
    return {
      ...run,
      ...(interrupt ? { status: "interrupted" as const, preview: null } : {}),
      ...(background === undefined ? {} : { background }),
    };
  });
  return changed ? next : tools;
}

/** The runs of `tools` whose call is in `messages` or that still run, and the calls those runs made (PRT-454). */
function keptRuns(tools: readonly ToolRun[], messages: readonly AgentMessage[]): readonly ToolRun[] {
  const calls = new Set<string>();
  for (const message of messages) {
    // A message is taken on its role alone (`agentMessage`): its content is read as what it may be, block by block.
    if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
    for (const block of message.content.map(assistantContent)) {
      if (block?.type === "toolCall" && typeof block.id === "string") calls.add(block.id);
    }
  }
  // A nested call comes after the call that made it: one pass keeps every level.
  const kept = tools.filter((run) => {
    const parent = run.parent_tool_call_id;
    if (run.status !== "running" && !calls.has(run.tool_call_id) && (parent === undefined || !calls.has(parent))) {
      return false;
    }
    calls.add(run.tool_call_id);
    return true;
  });
  return kept.length === tools.length ? tools : kept;
}

/** Applies `events` in order to a fresh state. */
export function replay(events: Iterable<ThreadEvent>): ThreadState {
  let state = emptyThreadState();
  for (const event of events) {
    state = reduce(state, event);
  }
  return state;
}
