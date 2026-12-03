/**
 * Background calls of an earlier process (AGT-389). A `task` or `job_start` call whose result says its work went on
 * in the background (`details.async.state: "running"`) follows that work through `tool_execution_update`s, which only
 * the process that ran it sends and no session file keeps. A call the thread's state has no run for came from an
 * earlier daemon (the transcript was read back from the session file), and its background work ended with that
 * process at the latest: its card gets a run rebuilt from the transcript instead, with what the later messages report
 * (each subagent's `subagent_result` or `task_wait` result, the job's `omfp_job` or `job_wait` result), and `cancelled`
 * for what never reported.
 */

import type { JsonObject, JsonValue, ToolRun, TranscriptEntry } from "@omfp/core";
import { isObject } from "../sdk/json.ts";

/** The message that delivers a subagent's result (AGT-382), and the tool that waits for one (AGT-383). */
const SUBAGENT_RESULT = "subagent_result";
const TASK_WAIT = "task_wait";
/** The message that tells the agent one of its background jobs ended (PRT-100), and the tool that waits for one. */
const JOB_ENDED = "omfp_job";
const JOB_WAIT = "job_wait";

const RESTORED = new WeakMap<readonly TranscriptEntry[], ReadonlyMap<string, ToolRun>>();

/** The rebuilt run of background call `id` of `transcript`, `undefined` when it is no such call. */
export function restoredRun(transcript: readonly TranscriptEntry[], id: string): ToolRun | undefined {
  let runs = RESTORED.get(transcript);
  if (runs === undefined) {
    runs = restoredRuns(transcript);
    RESTORED.set(transcript, runs);
  }
  return runs.get(id);
}

function restoredRuns(transcript: readonly TranscriptEntry[]): ReadonlyMap<string, ToolRun> {
  /** Subagent results by the `task` call that started them, then by their key in its card. */
  const subagents = new Map<string, Map<string, JsonObject>>();
  const jobs = new Map<string, JsonObject>();
  const started: { id: string; name: string; result: JsonObject; details: JsonObject; jobId: string }[] = [];
  const addResult = (record: unknown) => {
    if (!isObject(record) || typeof record.parentToolCallId !== "string" || typeof record.key !== "string") {
      return;
    }
    const results = subagents.get(record.parentToolCallId) ?? new Map<string, JsonObject>();
    results.set(record.key, record as JsonObject);
    subagents.set(record.parentToolCallId, results);
  };
  for (const { message } of transcript) {
    const details = message.details;
    if (!isObject(details)) {
      continue;
    }
    if (message.role === "custom" && message.customType === SUBAGENT_RESULT) {
      // Results held for the end of a run come together, as `results`.
      if (Array.isArray(details.results)) details.results.forEach(addResult);
      else addResult(details);
    } else if (message.role === "custom" && message.customType === JOB_ENDED) {
      // Ends held for the end of a run come together, as `jobs`.
      for (const job of Array.isArray(details.jobs) ? details.jobs : [details]) {
        if (isObject(job) && typeof job.jobId === "string") jobs.set(job.jobId, job as JsonObject);
      }
    } else if (message.role === "toolResult") {
      if (message.toolName === TASK_WAIT && Array.isArray(details.results)) {
        details.results.forEach(addResult);
      }
      if (message.toolName === JOB_WAIT && Array.isArray(details.jobs)) {
        for (const job of details.jobs) {
          if (isObject(job) && typeof job.jobId === "string") jobs.set(job.jobId, job as JsonObject);
        }
      }
      const async = details.async;
      if (
        typeof message.toolCallId === "string" &&
        isObject(async) &&
        async.state === "running" &&
        typeof async.jobId === "string"
      ) {
        const result = message as unknown as JsonObject;
        started.push({
          id: message.toolCallId,
          name: message.toolName ?? "",
          result,
          details: details as JsonObject,
          jobId: async.jobId,
        });
      }
    }
  }
  const runs = new Map<string, ToolRun>();
  for (const call of started) {
    const update =
      call.name === "task"
        ? taskUpdate(call.details, call.jobId, subagents.get(call.id))
        : jobUpdate(call.details, call.jobId, jobs.get(call.jobId));
    runs.set(call.id, {
      tool_call_id: call.id,
      tool_name: call.name,
      args: null,
      intent: null,
      status: "succeeded",
      partial_result: update.partial,
      preview: null,
      result: call.result,
      background: { job_id: call.jobId, state: update.state, output: update.output, exit_code: update.exitCode },
    });
  }
  return runs;
}

type EndState = "completed" | "failed" | "cancelled";

interface Update {
  partial: JsonValue;
  state: EndState;
  output: string | null;
  exitCode: number | null;
}

/** A `task` call's subagents: the results reported for its card's keys; one never reported was cancelled. */
function taskUpdate(details: JsonObject, jobId: string, reported: ReadonlyMap<string, JsonObject> | undefined): Update {
  const keys = (Array.isArray(details.progress) ? details.progress : []).flatMap((entry) =>
    isObject(entry) && typeof entry.id === "string" ? [entry.id] : [],
  );
  const results = keys.map((key): JsonObject => {
    const record = reported?.get(key);
    return record === undefined ? { id: key, status: "aborted", aborted: true, exitCode: 1 } : { ...record, id: key };
  });
  const statuses = results.map((record) => record.status);
  const state: EndState = statuses.includes("failed")
    ? "failed"
    : statuses.every((status) => status === "aborted")
      ? "cancelled"
      : "completed";
  return {
    partial: { content: [], details: { ...details, results, async: { state, jobId, type: "task" } } },
    state,
    output: null,
    exitCode: null,
  };
}

/** A background job: what its `omfp_job` message reported, else cancelled. */
function jobUpdate(details: JsonObject, jobId: string, ended: JsonObject | undefined): Update {
  const reported = ended?.state;
  const state: EndState = reported === "completed" || reported === "failed" ? reported : "cancelled";
  const output = typeof ended?.output === "string" ? ended.output : null;
  const exitCode = typeof ended?.exitCode === "number" ? ended.exitCode : null;
  return {
    partial: {
      content: output === null ? [] : [{ type: "text", text: output }],
      details: { ...details, async: { state, jobId }, ...(exitCode === null ? {} : { exitCode }) },
    },
    state,
    output,
    exitCode,
  };
}
