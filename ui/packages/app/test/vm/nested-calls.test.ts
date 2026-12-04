/** The calls a tool made itself (a `codemode` script's) as cards inside its card, live and from the transcript. */

import { describe, expect, test } from "bun:test";
import { type JsonObject, replay, type ThreadEvent, type ThreadState } from "@omfp/core";
import { expandedByDefault, type ToolCard, toolCard } from "../../src/vm/tool.ts";
import { items, messageView } from "../../src/vm/transcript.ts";

const pi = (event: JsonObject): ThreadEvent => ({ kind: "pi", event }) as unknown as ThreadEvent;

const CODE = 'const text = await tools.read({ path: "a.txt" });\nreturn text;';

const CALL: JsonObject = {
  role: "assistant",
  content: [{ type: "toolCall", id: "cm", name: "codemode", arguments: { code: CODE } }],
  stopReason: "toolUse",
  timestamp: 3,
};

/** A script `cm` reading `a.txt` (`cm/1`), its run ended with `output` unless it still runs. */
function scriptEvents(ended: boolean): ThreadEvent[] {
  return [
    pi({ type: "message_end", message: CALL }),
    pi({ type: "tool_execution_start", toolCallId: "cm", toolName: "codemode", args: { code: CODE } }),
    pi({
      type: "tool_execution_start",
      toolCallId: "cm/1",
      toolName: "read",
      parentToolCallId: "cm",
      args: { path: "a.txt" },
    }),
    pi({
      type: "tool_execution_end",
      toolCallId: "cm/1",
      toolName: "read",
      parentToolCallId: "cm",
      result: { content: [{ type: "text", text: "alpha" }] },
      isError: false,
    }),
    ...(ended
      ? [
          pi({
            type: "tool_execution_end",
            toolCallId: "cm",
            toolName: "codemode",
            result: { content: [{ type: "text", text: "Script completed in 0.1s\nalpha" }] },
            isError: false,
          }),
        ]
      : []),
  ];
}

/** The tool cards of the transcript's messages. */
function cards(state: ThreadState): ToolCard[] {
  return items(state).flatMap((item) =>
    item.kind.type === "message"
      ? messageView(state, item.kind.index).blocks.flatMap((block) => (block.type === "tool" ? [block.card] : []))
      : [],
  );
}

describe("nested calls", () => {
  // spec: UI-1161, UI-1162
  test("a codemode card shows its script and holds the calls the script made as cards of their own", () => {
    const running = cards(replay(scriptEvents(false)));
    expect(running.map((card) => card.name)).toEqual(["codemode"]);
    const [script] = running;
    expect(script?.view).toEqual({ kind: "codemode", code: CODE });
    expect(script?.status).toBe("running");
    // Live, the card starts open; settled, collapsed (UI-1161).
    expect(script !== undefined && expandedByDefault(script)).toBe(true);
    expect(script?.nested.map((call) => [call.toolCallId, call.name, call.status, call.result])).toEqual([
      ["cm/1", "read", "succeeded", "alpha"],
    ]);
    const [done] = cards(replay(scriptEvents(true)));
    expect(done?.result).toBe("Script completed in 0.1s\nalpha");
    expect(done?.nested[0]?.view).toMatchObject({ kind: "read", path: "a.txt" });
    expect(done !== undefined && expandedByDefault(done)).toBe(false);
  });

  // spec: UI-1162
  test("without runs, the calls the tool result records show with their status, duration and error", () => {
    const result = {
      role: "toolResult" as const,
      toolCallId: "cm",
      toolName: "codemode",
      content: [{ type: "text" as const, text: "Script failed" }],
      isError: true,
      nestedCalls: {
        calls: [
          { id: "cm/1", name: "read", arguments: { path: "a.txt" }, status: "ok", durationMs: 4 },
          { id: "cm/2", name: "bash", arguments: { command: "make" }, status: "error", error: "Denied: no." },
          { id: "cm/3", name: "bash", status: "unfinished" },
        ],
        complete: false,
      },
    };
    const card = toolCard(
      "cm",
      { type: "toolCall", id: "cm", name: "codemode", arguments: { code: CODE } },
      undefined,
      result,
      1,
    );
    expect(card.nested.map((call) => [call.name, call.status, call.durationMs, call.summary])).toEqual([
      ["read", "succeeded", 4, ""],
      ["bash", "failed", undefined, ""],
      ["bash", "interrupted", undefined, ""],
    ]);
    expect(card.nested[1]?.result).toBe("Denied: no.");
  });

  // spec: UI-054, UI-1161
  test("while the model writes the script, the card shows it as written", () => {
    const partialArgs = '{"code": "const a = await tools.read({ path: \\"a';
    const card = toolCard(
      "cm",
      { type: "toolCall", id: "cm", name: "codemode", arguments: {}, partialArgs },
      undefined,
      undefined,
      undefined,
    );
    expect(card.status).toBe("composing");
    expect(card.view).toEqual({ kind: "codemode", code: 'const a = await tools.read({ path: "a' });
    expect(card.summary).toBe("");
  });
});
