/**
 * `@omfp/core`: the thread model and the pure reducer over agent events and the daemon's (`event.ts`). No I/O,
 * no runtime dependencies.
 */

export {
  type AgentEvent,
  activity,
  agentEvent,
  type ThreadUpdate,
  updateOf,
  wireEvent,
  workerEvent,
} from "./activity.ts";
export { validateAskAnswers } from "./ask.ts";
export * as decode from "./decode.ts";
export type {
  NotifyRequest,
  OpenFileRequest,
  PiEvent,
  ProcessState,
  Resolution,
  SessionInfo,
  ThreadEvent,
} from "./event.ts";
export { resolution } from "./event.ts";
export { isObject, type JsonObject, type JsonValue } from "./json.ts";
export { applyActivity, reduce, replay } from "./reducer.ts";
export {
  type BackgroundJob,
  emptyThreadState,
  type JobState,
  type Notice,
  type NoticeFrame,
  type Presentation,
  type QueueState,
  type StreamingMessage,
  type ThreadState,
  type ToolRun,
  type ToolStatus,
  type TranscriptEntry,
  type Widget,
} from "./state.ts";
export type * from "./wire.ts";
export { agentMessage, availableSlashCommand, compactionResult } from "./wire.ts";
