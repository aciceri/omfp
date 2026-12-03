/** Calls a tool makes itself (a `codemode` script's): child runs of the call that made them (PRT-454). */

import { describe, expect, test } from "bun:test";
import type { JsonObject, ThreadEvent } from "../src/index.ts";
import { reduce, replay } from "../src/index.ts";
import { event, pi } from "./helpers.ts";

const SCRIPT_CALL: JsonObject = {
  role: "assistant",
  content: [{ type: "toolCall", id: "cm", name: "codemode", arguments: { code: "await tools.read({})" } }],
  stopReason: "toolUse",
  timestamp: 3,
};

/** A `codemode` call `cm` whose script reads a file (`cm/1`), then a `bash` (`cm/2`) that fails. */
function script(): ThreadEvent[] {
  const end = (toolCallId: string, toolName: string, isError: boolean, parentToolCallId?: string) =>
    pi({
      type: "tool_execution_end",
      toolCallId,
      toolName,
      ...(parentToolCallId === undefined ? {} : { parentToolCallId }),
      result: { content: [{ type: "text", text: `${toolName} done` }] },
      isError,
    });
  return [
    pi({ type: "message_end", message: SCRIPT_CALL }),
    pi({ type: "tool_execution_start", toolCallId: "cm", toolName: "codemode", args: { code: "…" } }),
    pi({ type: "tool_execution_start", toolCallId: "cm/1", toolName: "read", parentToolCallId: "cm", args: {} }),
    end("cm/1", "read", false, "cm"),
    pi({ type: "tool_execution_start", toolCallId: "cm/2", toolName: "bash", parentToolCallId: "cm", args: {} }),
    end("cm/2", "bash", true, "cm"),
    end("cm", "codemode", false),
  ];
}

describe("nested tool calls", () => {
  // spec: PRT-454
  test("each nested call is a run naming the call that made it, after it", () => {
    const state = replay(script());
    expect(
      state.tools.map((run) => [run.tool_call_id, run.tool_name, run.parent_tool_call_id ?? null, run.status]),
    ).toEqual([
      ["cm", "codemode", null, "succeeded"],
      ["cm/1", "read", "cm", "succeeded"],
      ["cm/2", "bash", "cm", "failed"],
    ]);
  });

  // spec: PRT-454
  test("a history keeps the nested runs of the calls it keeps and drops those of the calls it drops", () => {
    const state = replay(script());
    const history = (messages: JsonObject[]) =>
      event({ kind: "history", session: { session_id: "s1", resumed: true }, messages });
    expect(reduce(state, history([SCRIPT_CALL])).tools.map((run) => run.tool_call_id)).toEqual(["cm", "cm/1", "cm/2"]);
    expect(reduce(state, history([])).tools).toEqual([]);
  });
});
