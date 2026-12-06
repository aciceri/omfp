/**
 * Recorded thread fixtures for the client and app: `fixtures/threads/<name>.jsonl`.
 * The frames were recorded from omp 19.4.0 and converted to pi events and their daemon counterparts. Frames with no
 * counterpart (goal, live voice, prompt results, tool stream previews) were dropped.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ThreadEvent } from "../packages/core/src/index.ts";

export type FixtureName =
  | "text_reply"
  | "bash_tool_call"
  | "async_bash_tool_call"
  | "bash_tool_error"
  | "approval_granted"
  | "ask_answered"
  | "ask_cancelled"
  | "follow_up_then_abort"
  | "restart_with_history"
  | "read_tool_calls"
  | "edit_tool_calls"
  | "write_tool_calls"
  | "search_tool_calls"
  | "code_intel_tool_calls"
  | "todo_tool_calls"
  | "web_tool_calls"
  | "task_tool_call"
  | "local_command_output";

/** The `ThreadEvent`s of `ui/test/fixtures/threads/<name>.jsonl`. */
export function fixtureEvents(name: FixtureName): ThreadEvent[] {
  const path = join(import.meta.dir, "fixtures/threads", `${name}.jsonl`);
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as ThreadEvent);
}
