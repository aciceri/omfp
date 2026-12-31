/**
 * The shapes of jobs, their runs and terminals, and of the events of their topics, each said once: a decoder, and the
 * type of what it decodes (PRT-637).
 * The daemon builds these values by their type; a window takes them only through their decoder, which checks every
 * field named here and drops what is not.
 */

import { decode } from "@omfp/core";
import { ProfileName } from "./harness.ts";

const { arrayOf, bool, int, maybe, num, oneOf, str, struct, tagged, where } = decode;
type Of<D> = decode.Of<D>;

/** How many of something: a whole number, at least 0. */
export const Count = where(int, (made) => made >= 0);
/** A width or height of a terminal, in cells. */
const Cells = where(int, (made) => made > 0 && made <= 65_535);
/** Bytes as standard Base64 with its padding. */
export const Base64 = where(str, (made) =>
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(made),
);

/**
 * The principal behind a created entity: the user, the agent of a thread, or an MCP client outside omfp,
 * named by the provenance's `client`.
 */
export const CreatedBy = tagged("kind", {
  user: struct({ kind: oneOf(["user"]), handoffFrom: decode.optional(ProfileName) }),
  thread: struct({ kind: oneOf(["thread"]), threadId: str }),
  mcp: struct({ kind: oneOf(["mcp"]) }),
  /** A run of the declared job `job` of the entity's workspace (PRT-209). */
  job: struct({ job: str, kind: oneOf(["job"]) }),
});
export type CreatedBy = Of<typeof CreatedBy>;

/** Which output of a job a line comes from. */
export const JobStream = oneOf(["stdout", "stderr"]);
export type JobStream = Of<typeof JobStream>;

/** One output line of a job, without its line break. */
export const JobLine = struct({ stream: JobStream, text: str });
export type JobLine = Of<typeof JobLine>;

/** A job's process state (DMN-080). */
export const JobStatus = tagged("state", {
  running: struct({ state: oneOf(["running"]) }),
  /** The shell exited and both outputs closed. */
  exited: struct({
    /** Exit code; `null` when a signal ended it. */
    code: maybe(num),
    endedAt: num,
    /** The signal that ended it, if any. */
    signal: maybe(num),
    state: oneOf(["exited"]),
  }),
});
export type JobStatus = Of<typeof JobStatus>;

/** A shell command the daemon runs for a workspace (DMN-080). */
export const JobInfo = struct({
  /** Run as `sh -c <command>` in the workspace folder. */
  command: str,
  id: str,
  startedAt: num,
  status: JobStatus,
  workspaceId: str,
});
export type JobInfo = Of<typeof JobInfo>;

/** State of a `job/<id>` topic (PRT-041). */
export const JobState = struct({
  /** How many older lines were left out. */
  dropped: Count,
  job: JobInfo,
  /** The newest lines, at most 1 MiB of text, oldest first. */
  lines: arrayOf(JobLine),
});
export type JobState = Of<typeof JobState>;

/** The process state of a daemon-owned PTY session (TRM-100). */
export const TerminalStatus = tagged("state", {
  running: struct({ state: oneOf(["running"]) }),
  /** The shell exited; PTY output is still available in the topic snapshot. */
  exited: struct({ code: maybe(num), endedAt: num, state: oneOf(["exited"]) }),
});
export type TerminalStatus = Of<typeof TerminalStatus>;

/** An interactive PTY session (TRM-100). */
export const TerminalInfo = struct({
  cols: Cells,
  /** Run as `sh -c <command>` attached to a PTY. */
  command: str,
  /** Absolute working directory selected under the workspace. */
  cwd: str,
  id: str,
  rows: Cells,
  startedAt: num,
  status: TerminalStatus,
  workspaceId: str,
});
export type TerminalInfo = Of<typeof TerminalInfo>;

/** State of a `terminal/<id>` topic (TRM-100, TRM-103). */
export const TerminalState = struct({
  /** Raw bytes dropped from the bounded scrollback. */
  dropped: Count,
  /** Base64-encoded PTY bytes, oldest first; the client feeds these to its emulator. */
  scrollback: arrayOf(Base64),
  terminal: TerminalInfo,
});
export type TerminalState = Of<typeof TerminalState>;

/** How a run ended, or that it still runs (DMN-330). */
export const JobRunStatus = oneOf([
  "running",
  "succeeded",
  "failed",
  "killed",
  /** Not started: the job still ran, or its reused thread was busy (`reason`). */
  "skipped",
  /** Still running when the daemon stopped. */
  "interrupted",
]);
export type JobRunStatus = Of<typeof JobRunStatus>;

/** What started a run (DMN-330). */
export const RunTrigger = oneOf([
  "manual",
  "schedule",
  "service",
  /** A catch-up run for missed times (DMN-325). */
  "missed",
  /** A transient run of `jobs.start`. */
  "start",
]);
export type RunTrigger = Of<typeof RunTrigger>;

/** One run of a job (DMN-330); its id is a job id (`job/<id>`, `jobs.kill`). */
export const RunInfo = struct({
  /** The command a command run ran (its output is `job/<id>`); `null` for a prompt run. */
  command: maybe(str),
  endedAt: maybe(num),
  exitCode: maybe(num),
  id: str,
  /** The declared job; `null` for a transient run. */
  job: maybe(str),
  /** Why it was skipped or could not start. */
  reason: maybe(str),
  signal: maybe(num),
  startedAt: num,
  /** Who asked; `null` for the scheduler and the supervisor. */
  startedBy: maybe(CreatedBy),
  status: JobRunStatus,
  /** A prompt run's thread. */
  threadId: maybe(str),
  trigger: RunTrigger,
  workspaceId: str,
});
export type RunInfo = Of<typeof RunInfo>;

/** What a schedule does with times the daemon missed (DMN-325). */
export const MissedPolicy = oneOf([
  "skip",
  /** One catch-up run, however many times were missed. */
  "run",
]);
export type MissedPolicy = Of<typeof MissedPolicy>;

/** When a service starts again after its run ended (DMN-326). */
export const RestartPolicy = oneOf(["always", "on-failure"]);
export type RestartPolicy = Of<typeof RestartPolicy>;

/** When a declared job runs (DMN-990). */
export const JobTrigger = oneOf([
  /** Only when asked. */
  "manual",
  /** At the times of its cron `schedule` (DMN-323). */
  "schedule",
  /** Kept running (DMN-326). */
  "service",
]);
export type JobTrigger = Of<typeof JobTrigger>;

/** Which thread a prompt run sends to (DMN-992). */
export const PromptThread = oneOf([
  /** A new thread per run. */
  "new",
  /** The job's own thread, made on first use. */
  "reuse",
]);
export type PromptThread = Of<typeof PromptThread>;

/** The prompt a prompt job sends (DMN-992). */
export const JobPrompt = struct({
  approvalMode: maybe(str),
  /** The thread a run creates is disposable, as `threads.create`'s `ephemeral` (DMN-1403); not with `reuse`. */
  ephemeral: maybe(bool),
  model: maybe(str),
  text: str,
  thinkingLevel: maybe(str),
  thread: PromptThread,
  /** The tool list of the thread a run creates, as `threads.create`'s `tools` (DMN-1320); absent: every tool. */
  tools: maybe(arrayOf(str)),
});
export type JobPrompt = Of<typeof JobPrompt>;

/**
 * A job an init file or eval declares (`ctx.jobs.define`, DMN-990) with its defaults filled in (PRT-200); a job of
 * code (`run`) has neither `command` nor `prompt`.
 */
export const JobDefinition = struct({
  /** `sh -c` command; at most one of `command` and `prompt`. */
  command: maybe(str),
  /** Folder of a command run, relative to the workspace folder. */
  cwd: maybe(str),
  description: maybe(str),
  enabled: bool,
  missed: MissedPolicy,
  prompt: maybe(JobPrompt),
  restart: RestartPolicy,
  /** The cron expression of a `schedule` job. */
  schedule: maybe(str),
  trigger: JobTrigger,
});
export type JobDefinition = Of<typeof JobDefinition>;

/** Where a declared job stands (PRT-200). */
export const JobViewStatus = oneOf([
  "disabled",
  "idle",
  "running",
  /** A service between restarts (`nextAt`). */
  "waiting",
  /** A service killed through the protocol, or one that ended under `on-failure` without failing. */
  "stopped",
]);
export type JobViewStatus = Of<typeof JobViewStatus>;

/** A declared job with its state (PRT-200). */
export const JobView = struct({
  job: JobDefinition,
  /** The newest finished run that was not skipped. */
  lastRun: maybe(RunInfo),
  name: str,
  /** The next time of a schedule or a waiting service's restart (Unix ms). */
  nextAt: maybe(num),
  /** The running run. */
  run: maybe(RunInfo),
  status: JobViewStatus,
});
export type JobView = Of<typeof JobView>;

/** State of a `jobs/<workspaceId>` topic (PRT-200). */
export const JobsState = struct({
  /**
   * What is wrong with the declarations, one line each: an init file that failed to load (`<file>: <message>`), an
   * invalid schedule (`jobs.<name>.schedule: <reason>`); `null` when nothing is.
   */
  error: maybe(str),
  /** The jobs the workspace declares, by name. */
  jobs: arrayOf(JobView),
});
export type JobsState = Of<typeof JobsState>;

/** Change on a `job/<id>` topic, whose state is a `JobState` (PRT-041). */
export const JobEvent = tagged("kind", {
  /** One more output line. */
  job_output: struct({ kind: oneOf(["job_output"]), stream: JobStream, text: str }),
  /** The shell exited and both outputs closed. */
  job_exited: struct({ code: maybe(num), endedAt: num, kind: oneOf(["job_exited"]), signal: maybe(num) }),
});
export type JobEvent = Of<typeof JobEvent>;

/** Change on a `terminal/<id>` topic (TRM-100). */
export const TerminalEvent = tagged("kind", {
  /** Raw PTY bytes, base64-encoded for JSON transport. */
  output: struct({ data: Base64, kind: oneOf(["output"]) }),
  /** The PTY child exited. */
  exited: struct({ code: maybe(num), endedAt: num, kind: oneOf(["exited"]) }),
});
export type TerminalEvent = Of<typeof TerminalEvent>;

/** Change on a `jobs/<workspaceId>` topic, whose state is a `JobsState` (PRT-200). */
export const JobsEvent = tagged("kind", {
  /** The whole state: a file was applied or refused. */
  jobs_set: struct({ error: maybe(str), jobs: arrayOf(JobView), kind: oneOf(["jobs_set"]) }),
  /** One job changed, or appeared; replace it by name. */
  job_updated: struct({ job: JobView, kind: oneOf(["job_updated"]) }),
  /** A run started; the job's state comes with `job_updated`. */
  run_started: struct({ kind: oneOf(["run_started"]), run: RunInfo }),
  /** A run ended; the job's state comes with `job_updated`. */
  run_ended: struct({ kind: oneOf(["run_ended"]), run: RunInfo }),
});
export type JobsEvent = Of<typeof JobsEvent>;
