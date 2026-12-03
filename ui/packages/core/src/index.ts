/**
 * `@omfp/core`: the thread model and the pure reducer over pi's session events and the daemon's (`event.ts`). No I/O,
 * no runtime dependencies.
 */

export { validateAskAnswers } from "./ask.ts";
export type {
  NotifyRequest,
  OpenFileRequest,
  PiEvent,
  ProcessState,
  Resolution,
  SessionInfo,
  ThreadEvent,
} from "./event.ts";
export { isObject, type JsonObject, type JsonValue } from "./json.ts";
export { reduce, replay } from "./reducer.ts";
export {
  type BackgroundJob,
  emptyThreadState,
  type JobState,
  type LiveLine,
  type LiveOwner,
  type LivePhase,
  type LiveRole,
  type LiveSession,
  type Notice,
  type NoticeFrame,
  type Presentation,
  type QueueState,
  type StreamingMessage,
  type Subagent,
  type ThreadState,
  type ToolRun,
  type ToolStatus,
  type TranscriptEntry,
  type Widget,
} from "./state.ts";
export type * from "./wire.ts";

/**
 * The omp release the Rust daemon spoke (`omfp_core::OMP_VERSION`); the client's tests still announce it in their
 * fake `system.hello`. Nothing in the reducer depends on it.
 */
export const OMP_VERSION = "19.4.0";
