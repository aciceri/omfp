import { describe, expect, test } from "bun:test";
import {
  type AgentMessage,
  type AssistantContent,
  emptyThreadState,
  type JsonObject,
  type NoticeFrame,
  reduce,
  type ThreadEvent,
  type ThreadState,
} from "@omfp/core";
import { strings } from "../../src/strings/index.ts";
import { expandedByDefault } from "../../src/vm/tool.ts";
import {
  type Block,
  daySeparator,
  type Item,
  items,
  type MessageView,
  messageView,
  opensStep,
  rowContent,
  streamingView,
  transcriptOutline,
  turnOf,
} from "../../src/vm/transcript.ts";
import { fixture, fixtureUntil, isEvent } from "../widgets/chat/fixtures.ts";

function kinds(state: ThreadState): string[] {
  return items(state).map((item) =>
    item.kind.type === "message" ? messageView(state, item.kind.index).role : item.kind.type,
  );
}

function withMessage(message: AgentMessage): ThreadState {
  return { ...emptyThreadState(), transcript: [{ message_id: null, message }] };
}

describe("transcript items", () => {
  // spec: UI-040
  test("a text reply is a user message and an assistant text", () => {
    const state = fixture("text_reply");
    expect(kinds(state)).toEqual(["user", "assistant"]);
    const [block, ...rest] = messageView(state, 1).blocks;
    expect(rest).toEqual([]);
    expect(block?.type).toBe("text");
    expect(block?.type === "text" && block.text.length > 0).toBe(true);
  });

  // spec: UI-050
  test("tool results shown in their card are not listed again", () => {
    const state = fixture("bash_tool_call");
    expect(state.transcript.length).toBe(4);
    expect(kinds(state)).toEqual(["user", "assistant", "assistant"]);
  });

  // spec: UI-042
  test("the streaming reply is the last item with its text so far", () => {
    const state = fixtureUntil("text_reply", isEvent("message_update", "text_end"));
    expect(kinds(state).at(-1)).toBe("streaming");
    const blocks = streamingView(state)?.blocks ?? [];
    expect(blocks.length).toBe(1);
    expect(blocks[0]?.type === "text" && blocks[0].text.length > 0).toBe(true);
  });

  // spec: UI-043
  test("notices keep their order", () => {
    const frame: NoticeFrame = { type: "unknown", data: { type: "mystery" } };
    const state: ThreadState = {
      ...fixture("text_reply"),
      notices: [
        { position: 1, frame },
        { position: 2, frame },
        { position: 9, frame },
      ],
    };
    expect(kinds(state)).toEqual(["user", "notice", "assistant", "notice", "notice"]);
    expect(items(state).map((item) => item.key)).toEqual(["m0", "n0", "m1", "n1", "n2"]);
  });

  // spec: UI-1244, UI-1075
  test("an automatic compaction or retry is one row at its start, showing how it went on", () => {
    const frames: NoticeFrame[] = [
      { type: "auto_retry_start", data: { attempt: 1, maxAttempts: 3, delayMs: 1000, errorMessage: "429" } },
      { type: "unknown", data: { type: "mystery" } },
      { type: "auto_retry_start", data: { attempt: 2, maxAttempts: 3, delayMs: 2000, errorMessage: "429" } },
      { type: "compaction_start", data: { reason: "overflow" } },
    ];
    const base = fixture("text_reply");
    const at = (position: number, frame: NoticeFrame) => ({ position, frame });
    const live: ThreadState = { ...base, notices: frames.map((frame) => at(1, frame)) };
    const texts = (state: ThreadState) =>
      items(state).flatMap((item) => {
        const row = rowContent(state, item);
        return row?.type === "notice" ? [[item.key, row.row.text]] : [];
      });
    expect(texts(live)).toEqual([
      ["n0", "Provider error, retrying in 2s (attempt 2/3): 429"],
      ["n1", "Unrecognized mystery event"],
      ["n3", "Context overflowed, compacting…"],
    ]);
    const ended: ThreadState = {
      ...base,
      notices: [
        ...live.notices,
        at(2, { type: "compaction_end", data: { reason: "overflow", aborted: false, willRetry: true } }),
        at(2, { type: "auto_retry_end", data: { success: true, attempt: 2 } }),
        at(2, { type: "auto_retry_start", data: { attempt: 1, maxAttempts: 3, delayMs: 1000, errorMessage: "503" } }),
      ],
    };
    expect(texts(ended)).toEqual([
      ["n0", "Provider error, recovered after 2 retries"],
      ["n1", "Unrecognized mystery event"],
      ["n3", "Context compacted"],
      ["n6", "Provider error, retrying in 1s (attempt 1/3): 503"],
    ]);
  });

  // spec: UI-1243
  test("a reply that overflowed the context and that pi compacted and retried is a quiet note, not an error", () => {
    const failed: AgentMessage = {
      role: "assistant",
      content: [],
      stopReason: "error",
      errorMessage: "400 prompt is too long: 1103775 tokens > 1000000 maximum",
      timestamp: 2,
    };
    const base: ThreadState = {
      ...emptyThreadState(),
      transcript: [
        { message_id: "u", message: { role: "user", content: "go on", timestamp: 1 } },
        { message_id: "a", message: failed },
      ],
    };
    const compaction = (end: Partial<{ willRetry: boolean; errorMessage: string; aborted: boolean }>) =>
      ({
        ...base,
        notices: [
          { position: 2, frame: { type: "compaction_start", data: { reason: "overflow" } } },
          {
            position: 2,
            frame: { type: "compaction_end", data: { reason: "overflow", aborted: false, willRetry: true, ...end } },
          },
        ],
      }) as ThreadState;
    expect(messageView(base, 1)).toMatchObject({ error: failed.errorMessage });
    expect(messageView(base, 1).recovered).toBeUndefined();
    const recovered = messageView(compaction({}), 1);
    expect([recovered.error, recovered.recovered]).toEqual([undefined, true]);
    // A recovery that failed, or a compaction that does not retry, keeps the error.
    for (const end of [{ errorMessage: "Compaction failed: overloaded" }, { willRetry: false }, { aborted: true }]) {
      const view = messageView(compaction(end), 1);
      expect([view.error, view.recovered]).toEqual([failed.errorMessage, undefined]);
    }
  });

  // spec: UI-1244
  test("a compaction's row counts the context before it from the provider's usage of the last reply, when it has one", () => {
    const reply = (usage: JsonObject): AgentMessage => ({
      role: "assistant",
      content: [{ type: "text", text: "done" }],
      stopReason: "stop",
      usage,
      timestamp: 2,
    });
    const at = (message: AgentMessage): ThreadState => ({
      ...emptyThreadState(),
      transcript: [
        { message_id: "u", message: { role: "user", content: "go on", timestamp: 1 } },
        { message_id: "a", message },
      ],
      notices: [
        { position: 2, frame: { type: "compaction_start", data: { reason: "threshold" } } },
        {
          position: 2,
          frame: {
            type: "compaction_end",
            data: {
              reason: "threshold",
              aborted: false,
              willRetry: false,
              result: { summary: "s", firstKeptEntryId: "e", tokensBefore: 202_000, estimatedTokensAfter: 123_000 },
            },
          },
        },
      ],
    });
    const row = (state: ThreadState) =>
      items(state).flatMap((item) => {
        const content = rowContent(state, item);
        return content?.type === "notice" ? [content.row.text] : [];
      });
    expect(row(at(reply({ input: 1000, output: 500, cacheRead: 900_000, cacheWrite: 24_000 })))).toEqual([
      "Context compacted (925k → ~123k tokens)",
    ]);
    // Without a usage (a failed reply's is all zeros): pi's estimate, marked as one.
    expect(row(at(reply({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 })))).toEqual([
      "Context compacted (~202k → ~123k tokens)",
    ]);
    // A failed reply (an overflow) is passed over for the last reply the provider counted.
    const overflowed: ThreadState = {
      ...at(reply({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 })),
      transcript: [
        { message_id: "u0", message: { role: "user", content: "start", timestamp: 0 } },
        { message_id: "a0", message: reply({ input: 4, output: 10, cacheRead: 923_000, cacheWrite: 1_000 }) },
        { message_id: "u", message: { role: "user", content: "go on", timestamp: 1 } },
        { message_id: "a", message: reply({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }) },
      ],
    };
    expect(row({ ...overflowed, notices: overflowed.notices.map((n) => ({ ...n, position: 4 })) })).toEqual([
      "Context compacted (924k → ~123k tokens)",
    ]);
  });

  // spec: UI-043
  test("notices and custom system records each get their own row", () => {
    const frames: NoticeFrame[] = [
      { type: "extension_error", data: { extensionPath: "/x.ts", event: "session_start", error: "boom" } },
      { type: "unknown", data: { type: "mystery", level: "info" } },
      { type: "compaction_start", data: { reason: "manual" } },
    ];
    const state: ThreadState = {
      ...withMessage({
        role: "custom",
        display: false,
        customType: "mount-notice",
        content: "<system-notice>\nDevice inventory\n</system-notice>",
      }),
      notices: frames.map((frame) => ({ position: 1, frame })),
    };
    const rows = items(state).map((item) => rowContent(state, item));
    expect(rows.map((row) => row?.type)).toEqual(["system", "notice", "notice", "notice"]);
    expect(rows[0]).toEqual({ type: "system", row: { summary: "Device inventory", text: undefined } });
  });

  // spec: UI-041
  test("thinking is its own block unless it is narration", () => {
    const state = withMessage({
      role: "assistant",
      content: [
        { type: "thinking", thinking: "let me think" },
        { type: "thinking", thinking: "Here is the plan", narration: true },
        { type: "text", text: "done" },
      ],
    });
    expect(messageView(state, 0).blocks).toEqual([
      { type: "thinking", text: "let me think" },
      { type: "text", text: "Here is the plan" },
      { type: "text", text: "done" },
    ]);
  });

  // spec: UI-043
  test("other message kinds render as records with their JSON", () => {
    const view = messageView(withMessage({ role: "pythonExecution", code: "1 + 1", output: "2", exitCode: 0 }), 0);
    expect([view.role, view.label]).toEqual(["record", "python"]);
    const [block] = view.blocks;
    expect(block?.type === "record" && block.summary).toBe("1 + 1");
    expect(block?.type === "record" && block.json.includes('"exitCode": 0')).toBe(true);
  });

  // spec: DMN-1066
  test("the user's shell command renders as the card of a bash call, failed on a non-zero exit", () => {
    const view = messageView(
      withMessage({ role: "bashExecution", command: "ls", output: "a\nb", exitCode: 0, timestamp: 5 }),
      0,
    );
    expect([view.role, view.label]).toEqual(["record", "bash"]);
    const [block] = view.blocks;
    const card = block?.type === "tool" ? block.card : undefined;
    expect(card).toMatchObject({ name: "bash", status: "succeeded", result: "a\nb" });
    expect(card?.args).toContain('"command": "ls"');
    const failed = messageView(withMessage({ role: "bashExecution", command: "false", output: "", exitCode: 1 }), 0);
    const failedBlock = failed.blocks[0];
    expect(failedBlock?.type === "tool" && failedBlock.card.status).toBe("failed");
  });

  // spec: UI-1060
  test("an aborted shell command is an interrupted card, not a failed one, with its output and no exit code", () => {
    const view = messageView(
      withMessage({ role: "bashExecution", command: "sleep 9", output: "partial", exitCode: 130, cancelled: true }),
      0,
    );
    const [block] = view.blocks;
    const card = block?.type === "tool" ? block.card : undefined;
    expect(card).toMatchObject({
      status: "interrupted",
      result: "partial",
      view: { kind: "bash", exitCode: undefined },
    });
    expect(card === undefined ? undefined : expandedByDefault(card)).toBe(false);
  });

  // spec: UI-043
  test("a record with nothing to summarize has no record block to expand", () => {
    const view = messageView(withMessage({ role: "custom", customType: "marker", content: "", display: true }), 0);
    expect([view.role, view.label]).toEqual(["record", "custom"]);
    expect(view.blocks).toEqual([]);
  });

  test("user messages keep their images and steering mark", () => {
    const view = messageView(
      withMessage({
        role: "user",
        steering: true,
        content: [
          { type: "text", text: "look" },
          { type: "image", data: "AAAA", mimeType: "image/jpeg" },
        ],
      }),
      0,
    );
    expect(view.steering).toBe(true);
    expect(view.blocks).toEqual([
      { type: "text", text: "look" },
      { type: "image", mime: "image/jpeg", data: "AAAA", src: "data:image/jpeg;base64,AAAA" },
    ]);
  });

  // spec: UI-472
  test("a tool result's images reach its card with alt text naming the tool and its subject; no base64 in its text", () => {
    const png = { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" } as const;
    const state: ThreadState = {
      ...emptyThreadState(),
      transcript: [
        {
          message_id: null,
          message: {
            role: "assistant",
            content: [{ type: "toolCall", id: "c1", name: "read", arguments: { path: "/w/plot.png" } }],
          },
        },
        {
          message_id: null,
          message: {
            role: "toolResult",
            toolCallId: "c1",
            toolName: "read",
            content: [{ type: "text", text: "Read image file [image/png]" }, png, { ...png, mimeType: "image/jpeg" }],
          },
        },
      ],
    };
    const [block] = messageView(state, 0).blocks;
    const card = block?.type === "tool" ? block.card : undefined;
    expect(card?.images.map((image) => [image.mime, image.data, image.alt])).toEqual([
      ["image/png", "iVBORw0KGgo=", "Image 1 of 2 from read /w/plot.png"],
      ["image/jpeg", "iVBORw0KGgo=", "Image 2 of 2 from read /w/plot.png"],
    ]);
    expect(card?.result).toBe("Read image file [image/png]\n[image]\n[image]");
  });

  // spec: UI-1609
  test("images a thread's topic carries by reference load from their URL, in a message and in a tool's card", () => {
    const url = "/images/key/t1/abc";
    const state: ThreadState = {
      ...emptyThreadState(),
      transcript: [
        {
          message_id: null,
          message: { role: "user", content: [{ type: "image", url, mimeType: "image/png" }] },
        },
        {
          message_id: null,
          message: {
            role: "assistant",
            content: [{ type: "toolCall", id: "c1", name: "read", arguments: { path: "/w/shot.png" } }],
          },
        },
        {
          message_id: null,
          message: {
            role: "toolResult",
            toolCallId: "c1",
            toolName: "read",
            content: [{ type: "image", url: `${url}2`, mimeType: "image/png" }],
          },
        },
      ],
    };
    expect(messageView(state, 0).blocks).toEqual([{ type: "image", mime: "image/png", data: "", src: url }]);
    const [block] = messageView(state, 1).blocks;
    const card = block?.type === "tool" ? block.card : undefined;
    expect(card?.images.map((image) => image.src)).toEqual([`${url}2`]);
    expect(card?.result).toBe("[image]");
  });
});

/** A user's message, an assistant turn of two tool calls (thinking first) and a reply, a steer and its answer. */
function turns(): ThreadState {
  const call = (id: string, thinking?: string): AgentMessage => ({
    role: "assistant",
    content: [
      ...(thinking === undefined ? [] : [{ type: "thinking" as const, thinking }]),
      { type: "toolCall", id, name: "eval", arguments: { code: "1" } },
    ],
  });
  const result = (id: string): AgentMessage => ({
    role: "toolResult",
    toolCallId: id,
    toolName: "eval",
    content: [{ type: "text", text: "1" }],
  });
  const messages: AgentMessage[] = [
    { role: "user", content: "plot it" },
    call("c1"),
    result("c1"),
    call("c2", "again"),
    result("c2"),
    { role: "assistant", content: [{ type: "text", text: "done" }] },
    { role: "user", steering: true, content: "bigger" },
    { role: "assistant", content: [{ type: "text", text: "ok" }] },
  ];
  return { ...emptyThreadState(), transcript: messages.map((message) => ({ message_id: null, message })) };
}

/** Each message row's role, `+` after it when it continues its turn (no name line). */
function turnMarks(state: ThreadState): string[] {
  return items(state).flatMap((item) => {
    const content = rowContent(state, item);
    return content?.type === "message" ? [`${content.view.role}${content.continues ? "+" : ""}`] : [];
  });
}

describe("turns", () => {
  // spec: UI-470
  test("the assistant's messages after the first of a turn continue it; a user message starts the next", () => {
    expect(turnMarks(turns())).toEqual(["user", "assistant", "assistant+", "assistant+", "user", "assistant"]);
  });

  // spec: UI-470
  test("a notice or a record inside a turn does not start a new one", () => {
    const state = turns();
    const transcript = [...state.transcript];
    transcript.splice(3, 0, { message_id: null, message: { role: "bashExecution", command: "ls", output: "a" } });
    const frame: NoticeFrame = { type: "unknown", data: { type: "mystery" } };
    expect(turnMarks({ ...state, transcript, notices: [{ position: 3, frame }] })).toEqual([
      "user",
      "assistant",
      "record",
      "assistant+",
      "assistant+",
      "user",
      "assistant",
    ]);
  });

  // spec: UI-470, UI-191
  test("the streaming reply continues the turn the transcript ends in, and starts one after a user message", () => {
    const streaming: ThreadState["streaming"] = {
      message_id: "live",
      message: { role: "assistant", content: [{ type: "text", text: "…" }] },
    };
    const state = turns();
    expect(turnMarks({ ...state, streaming }).at(-1)).toBe("assistant+");
    const asked = { ...state, transcript: state.transcript.slice(0, 7), streaming };
    expect(turnMarks(asked).slice(-2)).toEqual(["user", "assistant"]);
  });
});

describe("turn of a row", () => {
  const turn = (state: ThreadState) => items(state).map((item) => turnOf(state, item));

  // spec: UI-922
  test("rows from the last user message on are open while the thread works, the latest exchange once it settles", () => {
    const working = { ...turns(), settled: false };
    expect(turn(working)).toEqual(["past", "past", "past", "past", "open", "open"]);
    expect(turn({ ...working, settled: true })).toEqual(["past", "past", "past", "past", "latest", "latest"]);
  });

  // spec: UI-922
  test("the streaming reply is open; a notice never is", () => {
    const streaming: ThreadState["streaming"] = {
      message_id: "live",
      message: { role: "assistant", content: [{ type: "text", text: "…" }] },
    };
    const frame: NoticeFrame = { type: "unknown", data: { type: "mystery" } };
    const working = { ...turns(), settled: false, streaming, notices: [{ position: 8, frame }] };
    expect(turn(working).slice(-3)).toEqual(["open", "past", "open"]);
  });
});

/** pi's `message_update` for the reply being streamed. */
function update(assistantMessageEvent: JsonObject): ThreadEvent {
  return { kind: "pi", event: { type: "message_update", assistantMessageEvent } } as ThreadEvent;
}

/** The finished tool-call fixture, then a reply streaming a finished text block and a second one growing. */
function streamingStates(): [ThreadState, ThreadState] {
  const opened = [
    { kind: "pi", event: { type: "message_start", message: { role: "assistant", content: [] } } } as ThreadEvent,
    update({ type: "text_start", contentIndex: 0, block: { type: "text", text: "" } }),
    update({ type: "text_delta", contentIndex: 0, delta: "First block." }),
    update({ type: "text_end", contentIndex: 0, content: "First block." }),
    update({ type: "text_start", contentIndex: 1, block: { type: "text", text: "" } }),
    update({ type: "text_delta", contentIndex: 1, delta: "Second" }),
  ];
  const before = opened.reduce(reduce, fixture("bash_tool_call"));
  return [before, reduce(before, update({ type: "text_delta", contentIndex: 1, delta: " half" }))];
}

describe("streaming cost", () => {
  // spec: UI-191
  test("a delta keeps the item list and the content of every row but the streaming one", () => {
    const [before, after] = streamingStates();
    expect(items(after)).toBe(items(before));
    const rows = items(after);
    expect(rows.at(-1)?.kind.type).toBe("streaming");
    for (const row of rows.slice(0, -1)) {
      expect(rowContent(after, row)).toBe(rowContent(before, row));
    }
    const streaming = rows.at(-1);
    expect(streaming && rowContent(after, streaming)).not.toBe(streaming && rowContent(before, streaming));
  });

  // spec: UI-191
  test("a delta changes the growing block of the streaming reply only", () => {
    const [before, after] = streamingStates();
    const [done, growing] = streamingView(after)?.blocks ?? [];
    const [doneBefore, growingBefore] = streamingView(before)?.blocks ?? [];
    expect(done).toBe(doneBefore);
    expect(growing).toEqual({ type: "text", text: "Second half" });
    expect(growingBefore).toEqual({ type: "text", text: "Second" });
  });

  // spec: UI-191
  test("a finished message keeps its view until its tool run or result changes", () => {
    const state = fixture("bash_tool_call");
    const view = messageView(state, 1);
    expect(messageView({ ...state, settled: !state.settled }, 1)).toBe(view);
    const tools = state.tools.map((run) => ({ ...run, status: "failed" as const }));
    expect(messageView({ ...state, tools }, 1)).not.toBe(view);
  });
});

/** Local time on `day` of November 2026 (or of another month and year), so the tests hold in any time zone. */
function local(day: number, hour: number, month = 11, year = 2026): number {
  return new Date(year, month - 1, day, hour, 30).getTime();
}

/** A transcript of user messages sent at `times` (`undefined`: without a timestamp). */
function sentAt(...times: (number | undefined)[]): ThreadState {
  return {
    ...emptyThreadState(),
    transcript: times.map((timestamp, index) => ({
      message_id: null,
      message: { role: "user", content: `m${index}`, ...(timestamp === undefined ? {} : { timestamp }) },
    })),
  };
}

function days(state: ThreadState) {
  return items(state).map((item) => (item.kind.type === "message" ? item.kind.day : undefined));
}

describe("day separators", () => {
  // spec: UI-750
  test("a message on another local day than the previous one is marked, midnight being the boundary", () => {
    const state = sentAt(local(12, 10), local(12, 23), local(13, 0), local(13, 9), local(15, 8));
    expect(days(state)).toEqual([
      { at: local(12, 10), first: true },
      undefined,
      { at: local(13, 0), first: false },
      undefined,
      { at: local(15, 8), first: false },
    ]);
  });

  // spec: UI-750
  test("messages without a usable timestamp are never marked nor compared", () => {
    const state = sentAt(undefined, local(12, 10), undefined, 0, local(12, 18), undefined, local(13, 9));
    expect(days(state)).toEqual([
      undefined,
      { at: local(12, 10), first: true },
      undefined,
      undefined,
      undefined,
      undefined,
      { at: local(13, 9), first: false },
    ]);
  });

  // spec: UI-750
  test("tool results shown in their call's card do not count as the previous message", () => {
    const state: ThreadState = {
      ...emptyThreadState(),
      transcript: [
        {
          message_id: null,
          message: {
            role: "assistant",
            content: [{ type: "toolCall", id: "c1", name: "bash", arguments: {} }],
            timestamp: local(12, 23),
          },
        },
        { message_id: null, message: { role: "toolResult", toolCallId: "c1", content: [], timestamp: local(13, 1) } },
        { message_id: null, message: { role: "user", content: "next", timestamp: local(13, 9) } },
      ],
    };
    expect(days(state)).toEqual([
      { at: local(12, 23), first: true },
      { at: local(13, 9), first: false },
    ]);
  });

  // spec: UI-750
  test("the first message is labelled only when it was not sent today", () => {
    const now = local(16, 9);
    expect(daySeparator({ at: local(16, 1), first: true }, now)).toBeUndefined();
    expect(daySeparator({ at: local(16, 1), first: false }, now)).toEqual({ label: "Today", date: "2026-11-16" });
    expect(daySeparator({ at: local(15, 23), first: true }, now)).toEqual({ label: "Yesterday", date: "2026-11-15" });
    expect(daySeparator({ at: local(14, 23), first: true }, now, "en-GB")).toEqual({
      label: "Sat 14 Nov",
      date: "2026-11-14",
    });
  });

  // spec: UI-750
  test("the year shows only for another year than the current one", () => {
    const newYear = local(1, 9, 1, 2027);
    expect(daySeparator({ at: local(12, 10), first: true }, local(16, 9), "en-GB")?.label).toBe("Thu 12 Nov");
    expect(daySeparator({ at: local(12, 10, 11, 2025), first: true }, local(16, 9), "en-GB")?.label).toBe(
      "Wed, 12 Nov 2025",
    );
    expect(daySeparator({ at: local(31, 22, 12, 2026), first: false }, newYear, "en-GB")?.label).toBe("Yesterday");
    expect(daySeparator({ at: local(30, 22, 12, 2026), first: false }, newYear, "en-GB")).toEqual({
      label: "Wed, 30 Dec 2026",
      date: "2026-12-30",
    });
  });
});

/** A `read` call of `path`. */
function readCall(id: string, path: string): AssistantContent {
  return { type: "toolCall", id, name: "read", arguments: { path } };
}

/** The result of read `id`: its text, failed with `isError`. */
function readResult(id: string, text: string, isError = false): AgentMessage {
  return { role: "toolResult", toolCallId: id, toolName: "read", content: [{ type: "text", text }], isError };
}

/** One assistant message of `content`, then `results`. */
function replyWith(content: AssistantContent[], ...results: AgentMessage[]): ThreadState {
  const messages: AgentMessage[] = [{ role: "assistant", content }, ...results];
  return { ...emptyThreadState(), transcript: messages.map((message) => ({ message_id: null, message })) };
}

/** Each block of `view`: a read group as `reads` and its calls, a tool card as `tool` and its call, else its type. */
function shape(view: MessageView | undefined): string[] {
  return (view?.blocks ?? []).map((block: Block) => {
    switch (block.type) {
      case "readGroup":
        return `reads ${block.cards.map((card) => card.toolCallId).join(",")}`;
      case "tool":
        return `tool ${block.card.toolCallId}`;
      default:
        return block.type;
    }
  });
}

/** The state of the read group of the first message of `state`. */
function groupStatus(state: ThreadState): string | undefined {
  const [block] = messageView(state, 0).blocks;
  return block?.type === "readGroup" ? block.status : undefined;
}

describe("read groups", () => {
  // spec: UI-765
  test("consecutive reads of one message are one group in call order; a lone read keeps its own card", () => {
    const three = replyWith([readCall("a", "src/a.rs"), readCall("b", "src/b.rs:10-20"), readCall("c", "src")]);
    expect(shape(messageView(three, 0))).toEqual(["reads a,b,c"]);
    expect(shape(messageView(replyWith([readCall("a", "src/a.rs")]), 0))).toEqual(["tool a"]);
  });

  // spec: UI-765
  test("text, thinking, another tool or a URL's read between reads ends the run", () => {
    const state = replyWith([
      { type: "text", text: "Reading." },
      readCall("a", "src/a.rs"),
      readCall("b", "src/b.rs"),
      { type: "text", text: "And this one." },
      readCall("c", "src/c.rs"),
      { type: "toolCall", id: "d", name: "bash", arguments: { command: "ls" } },
      readCall("e", "src/e.rs"),
      readCall("f", "src/f.rs"),
      { type: "thinking", thinking: "one more" },
      readCall("g", "src/g.rs"),
      readCall("h", "https://example.com/page"),
      readCall("i", "src/i.rs"),
    ]);
    expect(shape(messageView(state, 0))).toEqual([
      "text",
      "reads a,b",
      "text",
      "tool c",
      "tool d",
      "reads e,f",
      "thinking",
      "tool g",
      "tool h",
      "tool i",
    ]);
  });

  // spec: UI-765, UI-052
  test("the group runs while any read runs, else fails when a read failed; each read keeps its own state", () => {
    const calls = [readCall("a", "src/a.rs"), readCall("b", "src/missing.rs")];
    expect(groupStatus(replyWith(calls))).toBe("running");
    expect(groupStatus(replyWith(calls, readResult("a", "1:fn a() {}"), readResult("b", "1:fn b() {}")))).toBe(
      "succeeded",
    );
    const failed = replyWith(calls, readResult("a", "1:fn a() {}"), readResult("b", "Path not found", true));
    expect(groupStatus(failed)).toBe("failed");
    const [group] = messageView(failed, 0).blocks;
    expect(group?.type === "readGroup" && group.cards.map((card) => card.status)).toEqual(["succeeded", "failed"]);
    const running: ThreadState = {
      ...replyWith(calls, readResult("b", "Path not found", true)),
      tools: [
        {
          tool_call_id: "a",
          tool_name: "read",
          args: { path: "src/a.rs" },
          intent: null,
          status: "running",
          partial_result: null,
          preview: null,
          result: null,
          background: null,
        },
      ],
    };
    expect(groupStatus(running)).toBe("running");
  });

  // spec: UI-765, UI-191
  test("a read streamed after another joins its group, which keeps its identity while its reads stay", () => {
    const first = readCall("a", "src/a.rs");
    const second = readCall("b", "src/b.rs");
    const streamingWith = (content: AssistantContent[]): ThreadState => ({
      ...emptyThreadState(),
      streaming: { message_id: "live", message: { role: "assistant", content } },
    });
    expect(shape(streamingView(streamingWith([first])))).toEqual(["tool a"]);
    const joined = streamingView(streamingWith([first, second]));
    expect(shape(joined)).toEqual(["reads a,b"]);
    const before = streamingView(streamingWith([first, second, { type: "text", text: "Both" }]));
    const after = streamingView(streamingWith([first, second, { type: "text", text: "Both read." }]));
    expect(shape(after)).toEqual(["reads a,b", "text"]);
    expect(after?.blocks[0]).toBe(before?.blocks[0]);
    expect(after?.blocks[0]).toBe(joined?.blocks[0]);
  });
});

/** `messages` as a transcript; assistant messages are given as their content. */
function transcriptOf(...messages: (AgentMessage | AssistantContent[])[]): ThreadState {
  return {
    ...emptyThreadState(),
    transcript: messages.map((message) => ({
      message_id: null,
      message: Array.isArray(message) ? { role: "assistant", content: message } : message,
    })),
  };
}

/** Each row of `state`: its key, then the shape of its view (see {@link shape}). */
function rowShapes(state: ThreadState): string[][] {
  return items(state).map((item) => {
    const content = rowContent(state, item);
    return [item.key, ...(content?.type === "message" ? shape(content.view) : [content?.type ?? "none"])];
  });
}

describe("native activity", () => {
  const name = "antigravity.read";
  const call = (id: string, tool = name): AssistantContent => ({ type: "toolCall", id, name: tool });
  const done = (toolCallId: string, toolName = name) => ({
    role: "toolResult" as const,
    toolName,
    toolCallId,
    isError: false,
    content: [{ type: "text" as const, text: "completed" }],
  });

  // spec: UI-1989, UI-191
  test("a strip spans separate messages, mixed tools and out-of-order completions without losing call order", () => {
    const state = transcriptOf(
      [call("a")],
      [call("b", "antigravity.execute")],
      done("b", "antigravity.execute"),
      done("a"),
      [{ type: "thinking", thinking: " " }, call("c", "antigravity.omfp_catalog"), call("d", "antigravity.omfp_call")],
      done("c", "antigravity.omfp_catalog"),
      done("d", "antigravity.omfp_call"),
    );
    expect(rowShapes(state)).toEqual([["m0", "activity"]]);
    const [item] = items(state);
    if (!item) throw new Error("Missing row of completed calls");
    const content = rowContent(state, item);
    expect(rowContent(state, item)).toBe(content);
    const block = content?.type === "message" && content.view.blocks[0];
    expect(block && block.type === "activity" && block.cards.map((c) => c.toolCallId)).toEqual(["a", "b", "c", "d"]);
  });

  // spec: UI-1989
  test("messages with nothing to show take no row and never part a strip, on any day", () => {
    const state = transcriptOf(
      { role: "user", content: "Go", timestamp: local(12, 21) },
      { role: "assistant", content: [], stopReason: "stop", timestamp: local(12, 21) },
      { role: "assistant", content: [call("a", "claude.Read")], timestamp: local(12, 21) },
      done("a", "claude.Read"),
      { role: "assistant", content: [], stopReason: "stop", timestamp: local(12, 22) },
      [{ type: "thinking", thinking: " " }],
      { role: "assistant", content: [call("b", "claude.Bash")], timestamp: local(12, 22) },
      done("b", "claude.Bash"),
      { role: "assistant", content: [], timestamp: local(13, 1) },
      { role: "assistant", content: [{ type: "text", text: "Done" }], timestamp: local(13, 1) },
      { role: "assistant", content: [], stopReason: "aborted" },
      { role: "assistant", content: [], errorMessage: "stopped" },
    );
    expect(rowShapes(state)).toEqual([["m0", "text"], ["m2", "activity"], ["m9", "text"], ["m10"], ["m11"]]);
    const kinds = items(state).map(({ kind }) => (kind.type === "message" ? [kind.continues, kind.day?.at] : []));
    // The first shown reply names the assistant; the first shown message of a day carries its separator.
    expect(kinds).toEqual([
      [false, local(12, 21)],
      [false, undefined],
      [true, local(13, 1)],
      [true, undefined],
      [true, undefined],
    ]);
  });

  // spec: UI-1989, UI-1782, UI-052
  test("compact only matching native completions or bare failures with no arguments, intent, details or useful output", () => {
    const state = transcriptOf(
      [
        call("a"),
        { ...call("b"), arguments: {} },
        { ...call("c"), intent: "Open the receipt" },
        { ...call("d"), partialArgs: "{" },
        ...["e", "f", "g", "h", "i", "j", "k"].map((id) => call(id)),
        call("l", "local.read"),
        call("m", "codex.command"),
        call("n", "claude.Bash"),
        call("o", "antigravity.execute"),
        call("p", "codex.command"),
        call("q", "antigravity.execute"),
        call("r", "antigravity.execute"),
        call("s", "antigravity.execute"),
        { ...call("t", "antigravity.execute"), arguments: { command: "ls" } },
      ],
      done("a"),
      done("b"),
      done("c"),
      done("d"),
      { ...done("e"), isError: true },
      done("f", "antigravity.edit"),
      { ...done("g"), content: [{ type: "text", text: "output" }] },
      { ...done("h"), content: [{ type: "image", mimeType: "image/png", data: "eA==" }] },
      { ...done("i"), details: { key: "value" } },
      { ...done("j"), content: [{ type: "text", text: "failed" }] },
      done("l", "local.read"),
      { ...done("m", "codex.command"), content: [] },
      done("n", "claude.Bash"),
      { ...done("o", "antigravity.execute"), isError: true, content: [{ type: "text", text: "failed" }] },
      { ...done("p", "codex.command"), isError: true, content: [] },
      { ...done("q", "antigravity.execute"), isError: true, content: [{ type: "text", text: "permission denied" }] },
      { ...done("r", "antigravity.execute"), isError: true, content: [{ type: "text", text: "interrupted" }] },
      {
        ...done("s", "antigravity.execute"),
        isError: true,
        details: { exit: 1 },
        content: [{ type: "text", text: "failed" }],
      },
      { ...done("t", "antigravity.execute"), isError: true, content: [{ type: "text", text: "failed" }] },
    );
    expect(rowShapes(state)).toEqual([
      [
        "m0",
        "activity",
        "tool b",
        "tool c",
        "tool d",
        "tool e",
        "tool f",
        "tool g",
        "tool h",
        "tool i",
        "tool j",
        "tool k",
        "tool l",
        "activity",
        "tool q",
        "tool r",
        "tool s",
        "tool t",
      ],
    ]);
    const block = messageView(state, 0).blocks[12];
    expect(block?.type === "activity" && block.cards.map((c) => [c.toolCallId, c.status])).toEqual([
      ["m", "succeeded"],
      ["n", "succeeded"],
      ["o", "failed"],
      ["p", "failed"],
    ]);
  });

  // spec: UI-1989, UI-765
  test("interruption leaves a native call visible and preserves regular groups of file reads", () => {
    const state = transcriptOf(
      {
        role: "assistant",
        content: [readCall("a", "src/a.rs"), readCall("b", "src/b.rs"), call("c")],
        stopReason: "aborted",
      },
      readResult("a", "first"),
      readResult("b", "second"),
      done("c"),
    );
    expect(rowShapes(state)).toEqual([["m0", "reads a,b", "tool c"]]);
    expect(messageView(state, 0).interrupted).toBe(true);
  });

  // spec: UI-1989, UI-043, UI-750
  test("text, notices, days, interruptions and prompts break strips", () => {
    const frame: NoticeFrame = { type: "unknown", data: { type: "example" } };
    const state = transcriptOf(
      { role: "assistant", timestamp: local(12, 21), content: [call("a")] },
      done("a"),
      { role: "assistant", timestamp: local(13, 1), content: [call("b")] },
      done("b"),
      [call("c")],
      done("c"),
      [call("d"), { type: "text", text: "Visible" }, call("e")],
      done("d"),
      done("e"),
      { role: "assistant", content: [call("f")], stopReason: "aborted" },
      done("f"),
      { role: "user", content: "Next" },
      [call("g")],
      done("g"),
    );
    expect(rowShapes({ ...state, notices: [{ position: 4, frame }] })).toEqual([
      ["m0", "activity"],
      ["m2", "activity"],
      ["n0", "notice"],
      ["m4", "activity"],
      ["m6", "activity", "text", "activity"],
      ["m9", "tool f"],
      ["m11", "text"],
      ["m12", "activity"],
    ]);
  });
});

describe("squares", () => {
  const bash = (id: string, command = "ls"): AssistantContent => ({
    type: "toolCall",
    id,
    name: "bash",
    arguments: { command },
  });
  const output = (toolCallId: string, text = "a.ts", isError = false): AgentMessage => ({
    role: "toolResult",
    toolName: "bash",
    toolCallId,
    isError,
    content: [{ type: "text", text }],
  });
  const thinking = (text: string): AssistantContent => ({ type: "thinking", thinking: text });
  const text = (value: string): AssistantContent => ({ type: "text", text: value });
  /** Each row of `state` as squares: its key, then its blocks, a strip as its steps (a call's id, a thinking's text). */
  const squares = (state: ThreadState): string[][] =>
    items(state, "squares").map((item) => {
      const content = rowContent(state, item);
      return content?.type !== "message"
        ? [item.key, content?.type ?? "none"]
        : [
            item.key,
            ...content.view.blocks.map((block) =>
              block.type === "steps"
                ? block.steps.map((step) => (step.type === "tool" ? step.card.toolCallId : `"${step.text}"`)).join(" ")
                : block.type,
            ),
          ];
    });
  const live = (state: ThreadState, content: AssistantContent[]): ThreadState => ({
    ...state,
    streaming: { message_id: "live", message: { role: "assistant", content } },
  });

  // spec: UI-2130
  test("calls with their input and output and the thinking between them are one strip, whatever the harness", () => {
    const state = transcriptOf(
      { role: "user", content: "Go" },
      [thinking("Look around"), bash("a")],
      output("a"),
      [bash("b"), readCall("c", "src/c.rs"), readCall("d", "src/d.rs")],
      output("b", "No such file", true),
      readResult("c", "1:fn c() {}"),
      readResult("d", "1:fn d() {}"),
      [{ type: "toolCall", id: "e", name: "claude.Bash", arguments: { command: "ls" } }],
      [thinking(" "), text(" ")],
      [{ type: "redactedThinking" }, { type: "toolCall", id: "f", name: "codex.omfp_call" }],
    );
    expect(squares(state)).toEqual([
      ["m0", "text"],
      ["m1", `"Look around" a b c d e "${strings.chat.redactedThinking}" f`],
    ]);
    // The other detail keeps its cards and groups.
    expect(rowShapes(state).slice(1)).toEqual([
      ["m1", "thinking", "tool a"],
      ["m3", "tool b", "reads c,d"],
      ["m7", "tool e"],
      ["m9", "thinking", "tool f"],
    ]);
  });

  // spec: UI-2130
  test("text, a question or card for the user, an error, a notice, a day and a prompt part strips", () => {
    const frame: NoticeFrame = { type: "unknown", data: { type: "example" } };
    const state = transcriptOf(
      { role: "assistant", timestamp: local(12, 21), content: [bash("a")] },
      { role: "assistant", timestamp: local(13, 1), content: [bash("b"), text("Now the card"), bash("c")] },
      [bash("d")],
      [{ type: "toolCall", id: "e", name: "omfp_card", arguments: { widget: "chart" } }],
      [bash("f")],
      [{ type: "toolCall", id: "g", name: "ask", arguments: {} }, bash("h")],
      [bash("i")],
      { role: "assistant", content: [bash("j")], errorMessage: "overloaded" },
      [bash("k")],
      { role: "user", content: "Next" },
      [bash("l")],
      { role: "assistant", content: [bash("m")], stopReason: "aborted" },
    );
    expect(squares({ ...state, notices: [{ position: 7, frame }] })).toEqual([
      ["m0", "a"],
      ["m1", "b", "text", "c d"],
      ["m3", "tool"],
      ["m4", "f"],
      ["m5", "tool", "h i"],
      ["n0", "notice"],
      ["m7", "j"],
      ["m8", "k"],
      ["m9", "text"],
      ["m10", "l m"],
    ]);
    const last = items(state, "squares").at(-1);
    const content = last && rowContent(state, last);
    expect(content?.type === "message" && content.view.interrupted).toBe(true);
  });

  // spec: UI-2130, UI-191
  test("the reply being streamed joins the strip until it says something, and leaves finished rows as they were", () => {
    const settled = transcriptOf({ role: "user", content: "Go" }, [text("First"), bash("a")], output("a"));
    // Nothing yet, then thinking without a word, then with one, then a call.
    expect(squares(live(settled, []))).toEqual([
      ["m0", "text"],
      ["m1", "text", "a"],
    ]);
    expect(squares(live(settled, [thinking("")]))[1]).toEqual(["m1", "text", 'a ""']);
    expect(squares(live(settled, [thinking("Hm")]))[1]).toEqual(["m1", "text", 'a "Hm"']);
    expect(squares(live(settled, [thinking("Hm"), bash("b")]))[1]).toEqual(["m1", "text", 'a "Hm" b']);
    expect(squares(live(settled, [thinking("Hm"), text("So")]))).toEqual([
      ["m0", "text"],
      ["m1", "text", "a"],
      ["m3", '"Hm"', "text"],
    ]);
    const before = live(settled, [thinking("Hm"), text("So")]);
    const after = live(settled, [thinking("Hm"), text("So far")]);
    const [, row] = items(before, "squares");
    if (!row) throw new Error("Missing the row of the first reply");
    expect(items(after, "squares")).toBe(items(before, "squares"));
    expect(rowContent(after, row)).toBe(rowContent(before, row));
  });

  // spec: UI-2130, UI-2133, UI-191
  test("both details of one conversation keep their rows while the other is read", () => {
    const state = transcriptOf([bash("a")], output("a"), [bash("b")], output("b"));
    const full = items(state);
    const folded = items(state, "squares");
    const contents = [...full, ...folded].map((item) => rowContent(state, item));
    expect(items(state)).toBe(full);
    expect(items(state, "squares")).toBe(folded);
    for (const [index, item] of [...full, ...folded].entries()) {
      expect(rowContent(state, item)).toBe(contents[index]);
    }
  });

  // spec: UI-2131, UI-1989
  test("only a call recorded without its input and output has nothing to open", () => {
    const state = transcriptOf(
      [
        { type: "toolCall", id: "a", name: "claude.Bash" },
        { type: "toolCall", id: "b", name: "claude.Bash" },
        { type: "toolCall", id: "c", name: "claude.Bash" },
        { type: "toolCall", id: "d", name: "claude.Bash", arguments: { command: "ls" } },
        bash("e"),
      ],
      { ...output("a", "completed"), toolName: "claude.Bash" },
      { ...output("b", "failed", true), toolName: "claude.Bash" },
      { ...output("c", "a.ts"), toolName: "claude.Bash" },
      { ...output("d", "completed"), toolName: "claude.Bash" },
      output("e", ""),
    );
    const [block] = messageView(state, 0, "squares").blocks;
    expect(block?.type === "steps" && block.steps.map((step) => opensStep(step))).toEqual([
      false,
      false,
      true,
      true,
      true,
    ]);
  });
});

describe("quiet OMFP calls", () => {
  const tool = (id: string, name: string): AssistantContent => ({ type: "toolCall", id, name });
  const result = (toolCallId: string, toolName: string): AgentMessage => ({
    role: "toolResult",
    toolCallId,
    toolName,
    content: [{ type: "text", text: "Saved a change" }],
  });
  const pair = (id: string, name: string): [AssistantContent[], AgentMessage] => [[tool(id, name)], result(id, name)];

  // spec: UI-1796, UI-191
  test("native OMFP and Pi customization receipts join across calls only within one harness", () => {
    const state = transcriptOf(
      ...pair("a", "codex.omfp_catalog"),
      ...pair("b", "codex.omfp_call"),
      ...pair("c", "claude.mcp__omfp__omfp_catalog"),
      ...pair("d", "claude.mcp__omfp__omfp_call"),
      ...pair("e", "antigravity.omfp_catalog"),
      ...pair("f", "antigravity.omfp_call"),
      ...pair("g", "palette_list"),
      ...pair("h", "palette_edit"),
      ...pair("i", "overlay_inspect"),
      ...pair("j", "overlay_preview"),
      ...pair("k", "overlay_edit"),
    );
    expect(rowShapes(state)).toEqual([
      ["m0", "omfpGroup"],
      ["m4", "omfpGroup"],
      ["m8", "omfpGroup"],
      ["m12", "omfpGroup"],
    ]);
    const [item] = items(state);
    if (!item) throw new Error("Missing OMFP group for Codex");
    expect(items(state)).toBe(items(state));
    expect(rowContent(state, item)).toBe(rowContent(state, item));
  });

  // spec: UI-1796, UI-050
  test("even inside one reply, a result needs to name the matching tool to be folded", () => {
    const name = "codex.omfp_call";
    const state = transcriptOf(
      ["a", "b", "c", "d", "e", "f"].map((id) => tool(id, name)),
      result("a", name),
      { role: "toolResult", toolCallId: "b" },
      result("c", name),
      result("d", "codex.omfp_eval"),
      result("e", name),
      result("f", name),
    );
    expect(rowShapes(state)).toEqual([["m0", "tool a", "tool b", "tool c", "tool d", "omfpGroup"]]);
  });

  // spec: UI-1796, UI-043, UI-750
  test("notice and day boundaries remain visible between completed calls", () => {
    const name = "overlay_edit";
    const frame: NoticeFrame = { type: "unknown", data: { type: "mystery" } };
    const state = transcriptOf(
      { role: "assistant", content: [tool("a", name)], timestamp: local(12, 21) },
      result("a", name),
      { role: "assistant", content: [tool("b", name)], timestamp: local(12, 23) },
      result("b", name),
      { role: "assistant", content: [tool("c", name)], timestamp: local(13, 1) },
      result("c", name),
    );
    expect(rowShapes(state)).toEqual([
      ["m0", "omfpGroup"],
      ["m4", "tool c"],
    ]);
    expect(rowShapes({ ...state, notices: [{ position: 1, frame }] })).toEqual([
      ["m0", "tool a"],
      ["n0", "notice"],
      ["m2", "tool b"],
      ["m4", "tool c"],
    ]);
  });

  // spec: UI-1796, UI-765
  test("live work, evaluations, other tools, images and messages break a run of completed calls", () => {
    const name = "codex.omfp_call";
    const state = transcriptOf(
      ...pair("a", name),
      [tool("b", name)],
      ...pair("c", name),
      ...pair("d", "codex.omfp_eval"),
      ...pair("e", name),
      ...pair("f", "unknown.codex.omfp_call"),
      ...pair("g", name),
      { role: "user", content: "Next" },
      ...pair("h", name),
      [{ type: "text", text: "I need a decision." }],
      ...pair("i", name),
      [tool("image", name)],
      {
        role: "toolResult",
        toolCallId: "image",
        toolName: name,
        content: [{ type: "image", mimeType: "image/png", data: "AQID" }],
      },
      ...pair("j", name),
      [readCall("r", "one.txt")],
      readResult("r", "1"),
      ...pair("k", name),
      { role: "assistant", errorMessage: "stopped", content: [tool("n", name)] },
      result("n", name),
      ...pair("m", name),
    );
    expect(rowShapes(state).flatMap((row) => row.slice(1))).toEqual([
      "tool a",
      "tool b",
      "tool c",
      "tool d",
      "tool e",
      "tool f",
      "tool g",
      "text",
      "tool h",
      "text",
      "tool i",
      "tool image",
      "tool j",
      "tool r",
      "tool k",
      "tool n",
      "tool m",
    ]);
  });
});

describe("read groups across messages", () => {
  const ask: AgentMessage = { role: "user", content: "read them" };

  // spec: UI-765, UI-042
  test("reads in the next messages of a turn join the row whose reads they continue; their results do not break it", () => {
    const state = transcriptOf(
      ask,
      [{ type: "text", text: "Looking." }, readCall("a", "src/a.rs")],
      readResult("a", "1:a"),
      [readCall("b", "src/b.rs")],
      readResult("b", "Path not found", true),
      [
        { type: "text", text: "  " },
        { type: "thinking", thinking: "" },
        readCall("c", "src/c.rs"),
        readCall("d", "src"),
      ],
      readResult("c", "1:c"),
      readResult("d", "c.rs"),
      [{ type: "text", text: "Done." }],
    );
    expect(rowShapes(state)).toEqual([
      ["m0", "text"],
      ["m1", "text", "reads a,b,c,d"],
      ["m8", "text"],
    ]);
    const [, group] = items(state);
    expect(group?.kind.type === "message" && group.kind.joined).toEqual([3, 5]);
    const content = group === undefined ? undefined : rowContent(state, group);
    const block = content?.type === "message" ? content.view.blocks[1] : undefined;
    expect(block?.type === "readGroup" && block.cards.map((card) => card.status)).toEqual([
      "succeeded",
      "failed",
      "succeeded",
      "succeeded",
    ]);
    expect(block?.type === "readGroup" && block.status).toBe("failed");
    // The joined row keeps its content while nothing it shows changes (UI-191).
    expect(group && rowContent({ ...state, settled: !state.settled }, group)).toBe(content);
  });

  // spec: UI-765
  test("a message showing anything else, or reads after something else, keeps its own row", () => {
    const read = (id: string) => readCall(id, `src/${id}.rs`);
    expect(rowShapes(transcriptOf([read("a")], [{ type: "thinking", thinking: "hm" }, read("b")]))).toEqual([
      ["m0", "tool a"],
      ["m1", "thinking", "tool b"],
    ]);
    expect(rowShapes(transcriptOf([read("a")], [read("b"), { type: "text", text: "so" }]))).toEqual([
      ["m0", "tool a"],
      ["m1", "tool b", "text"],
    ]);
    expect(rowShapes(transcriptOf([read("a"), { type: "text", text: "so" }], [read("b")]))).toEqual([
      ["m0", "tool a", "text"],
      ["m1", "tool b"],
    ]);
    const bash: AssistantContent = { type: "toolCall", id: "x", name: "bash", arguments: { command: "ls" } };
    expect(rowShapes(transcriptOf([read("a")], [bash], [read("b")]))).toEqual([
      ["m0", "tool a"],
      ["m1", "tool x"],
      ["m2", "tool b"],
    ]);
    expect(rowShapes(transcriptOf([read("a")], [readCall("u", "https://example.com")]))).toEqual([
      ["m0", "tool a"],
      ["m1", "tool u"],
    ]);
    const failed: AgentMessage = { role: "assistant", content: [read("a")], errorMessage: "overloaded" };
    expect(rowShapes(transcriptOf(failed, [read("b")]))).toEqual([
      ["m0", "tool a"],
      ["m1", "tool b"],
    ]);
  });

  // spec: UI-765, UI-043, UI-750
  test("a notice or another day between two messages of reads keeps them apart", () => {
    const frame: NoticeFrame = { type: "unknown", data: { type: "mystery" } };
    const reads = transcriptOf([readCall("a", "src/a.rs")], [readCall("b", "src/b.rs")]);
    expect(rowShapes(reads)).toEqual([["m0", "reads a,b"]]);
    expect(rowShapes({ ...reads, notices: [{ position: 1, frame }] })).toEqual([
      ["m0", "tool a"],
      ["n0", "notice"],
      ["m1", "tool b"],
    ]);
    const days = transcriptOf(
      { role: "assistant", content: [readCall("a", "src/a.rs")], timestamp: local(12, 23) },
      { role: "assistant", content: [readCall("b", "src/b.rs")], timestamp: local(13, 1) },
    );
    expect(rowShapes(days)).toEqual([
      ["m0", "tool a"],
      ["m1", "tool b"],
    ]);
  });

  // spec: UI-765, UI-191
  test("a streamed reply of reads joins the open row, which streams; the item list stays while it grows", () => {
    const state = transcriptOf(ask, [readCall("a", "src/a.rs")], readResult("a", "1:a"));
    const streamingWith = (content: AssistantContent[]): ThreadState => ({
      ...state,
      streaming: { message_id: "live", message: { role: "assistant", content } },
    });
    const composing = streamingWith([{ type: "toolCall", id: "b", name: "read", partialArgs: '{"pa' }]);
    const live = items(composing);
    expect(live.map((item) => item.key)).toEqual(["m0", "m1"]);
    expect(live[1]?.kind.type === "message" && live[1].kind.live).toBe(true);
    const row = live[1] === undefined ? undefined : rowContent(composing, live[1]);
    expect(row?.type === "message" && row.streaming).toBe(true);
    expect(rowShapes(composing)).toEqual([
      ["m0", "text"],
      ["m1", "reads a,b"],
    ]);
    const written = streamingWith([readCall("b", "src/b.rs")]);
    expect(items(written)).toBe(live);
    expect(rowContent(written, live[0] as Item)).toBe(rowContent(composing, live[0] as Item));
    expect(rowShapes(streamingWith([{ type: "thinking", thinking: "next" }]))).toEqual([
      ["m0", "text"],
      ["m1", "tool a"],
      ["m3", "thinking"],
    ]);
  });

  // spec: UI-042
  test("the streaming row keeps the key its finished message will take, so settling preserves its measured height", () => {
    const before = transcriptOf(ask);
    const live: ThreadState = {
      ...before,
      streaming: { message_id: "m-live", message: { role: "assistant", content: [{ type: "text", text: "hi" }] } },
    };
    const settled = transcriptOf(ask, { role: "assistant", content: [{ type: "text", text: "hi" }] });
    const nextLive: ThreadState = {
      ...settled,
      streaming: { message_id: "m-next", message: { role: "assistant", content: [{ type: "text", text: "again" }] } },
    };
    expect(items(live).at(-1)?.key).toBe("m1");
    expect(items(settled).at(-1)?.key).toBe("m1");
    expect(items(nextLive).at(-1)?.key).toBe("m2");
  });
});

describe("interrupted replies", () => {
  // spec: UI-1022
  test("an aborted reply is interrupted without an error; another failure keeps its error", () => {
    const view = (message: AgentMessage) => {
      const state = transcriptOf(message);
      const [item] = items(state);
      const content = item === undefined ? undefined : rowContent(state, item);
      return content?.type === "message" ? content.view : undefined;
    };
    const aborted = view({
      role: "assistant",
      content: [{ type: "text", text: "Starting" }],
      stopReason: "aborted",
      errorMessage: "The operation was aborted.",
    });
    expect([aborted?.error, aborted?.interrupted]).toEqual([undefined, true]);
    const failed = view({ role: "assistant", content: [], stopReason: "error", errorMessage: "overloaded" });
    expect([failed?.error, failed?.interrupted]).toEqual(["overloaded", undefined]);
  });

  // spec: UI-2130
  test("unanswered calls in aborted, errored, past-turn, or stopped-history messages are interrupted, never pending", () => {
    const call = (id: string, name = "bash"): AssistantContent => ({
      type: "toolCall",
      id,
      name,
      arguments: { command: id },
    });
    const statusOf = (state: ThreadState, index: number) => {
      const [block] = messageView(state, index).blocks;
      return block?.type === "tool" ? block.card.status : undefined;
    };
    // Aborted and errored replies mark unanswered calls interrupted even while a later turn is running.
    const aborted: ThreadState = {
      ...transcriptOf(
        { role: "assistant", content: [call("a")], stopReason: "aborted" },
        { role: "assistant", content: [call("b")], stopReason: "error", errorMessage: "boom" },
      ),
      process: { state: "running" },
      settled: false,
    };
    expect([statusOf(aborted, 0), statusOf(aborted, 1)]).toEqual(["interrupted", "interrupted"]);

    // Cold restored history on a stopped/settled thread marks orphan calls interrupted.
    const cold: ThreadState = {
      ...transcriptOf({ role: "assistant", content: [call("orphan")], stopReason: "toolUse" }),
      session: { session_id: "s1", resumed: true },
      process: { state: "stopped" },
      settled: true,
    };
    expect(statusOf(cold, 0)).toBe("interrupted");
    // While actively running with no later prompt, an unanswered call in the current turn remains pending.
    expect(statusOf({ ...cold, process: { state: "running" }, settled: false }, 0)).toBe("pending");

    // Once a new non-steering user prompt follows, an earlier turn's orphan stays interrupted even while the new turn runs.
    const nextTurn: ThreadState = {
      ...transcriptOf(
        { role: "user", content: "turn 1" },
        { role: "assistant", content: [call("old")], stopReason: "toolUse" },
        { role: "user", content: "turn 2" },
        { role: "assistant", content: [call("now")], stopReason: "toolUse" },
      ),
      session: { session_id: "s1", resumed: true },
      process: { state: "running" },
      settled: false,
    };
    expect([statusOf(nextTurn, 1), statusOf(nextTurn, 3)]).toEqual(["interrupted", "pending"]);

    // A mid-turn steering message does not prematurely interrupt the current turn's pending call.
    const steered: ThreadState = {
      ...transcriptOf(
        { role: "user", content: "turn 1" },
        { role: "assistant", content: [call("mid")], stopReason: "toolUse" },
        { role: "user", content: "adjust", steering: true },
      ),
      session: { session_id: "s1", resumed: true },
      process: { state: "running" },
      settled: false,
    };
    expect(statusOf(steered, 1)).toBe("pending");

    // A bare native "interrupted" result is outcome-only in squares mode (opens nothing).
    const nativeInterrupted = transcriptOf(
      { role: "assistant", content: [{ type: "toolCall", id: "ni", name: "codex.wait" }], stopReason: "toolUse" },
      {
        role: "toolResult",
        toolCallId: "ni",
        toolName: "codex.wait",
        isError: true,
        content: [{ type: "text", text: "interrupted" }],
      },
    );
    const [stepsBlock] = messageView(nativeInterrupted, 0, "squares").blocks;
    const [step] = stepsBlock?.type === "steps" ? stepsBlock.steps : [];
    expect(step?.type === "tool" && [step.card.status, opensStep(step)]).toEqual(["interrupted", false]);
  });
});

describe("transcript outline", () => {
  // spec: UI-042, UI-1250, UI-2130
  test("the rail reads narration and prompts without formatting offscreen tool payloads", () => {
    let reads = 0;
    const state: ThreadState = {
      ...emptyThreadState(),
      transcript: [
        { message_id: null, message: { role: "user", content: [{ type: "text", text: "prompt" }] } },
        {
          message_id: "1",
          message: {
            role: "assistant",
            content: [
              { type: "thinking", thinking: "private" },
              { type: "thinking", thinking: "progress", narration: true },
              {
                type: "toolCall",
                id: "c",
                name: "bash",
                arguments: {
                  get command() {
                    reads++;
                    return "ls";
                  },
                },
              },
            ],
          },
        },
        {
          message_id: "2",
          message: {
            role: "assistant",
            content: [
              { type: "text", text: " " },
              { type: "text", text: "done" },
            ],
          },
        },
        { message_id: null, message: { role: "custom", display: false, content: "hidden" } },
      ],
    };
    for (const detail of ["full", "squares"] as const) {
      const outline = transcriptOutline(state, items(state, detail));
      expect(outline.map((entry) => entry.text)).toEqual(["prompt", "progress", detail === "full" ? "" : "done"]);
    }
    expect(reads).toBe(0);
    messageView(state, 1);
    expect(reads).toBeGreaterThan(0);
  });

  // spec: UI-1250
  test("the message rows in order: who, the first text on one line, when, steering", () => {
    const long = "word ".repeat(80);
    const state: ThreadState = {
      ...emptyThreadState(),
      transcript: [
        { message_id: null, message: { role: "user", content: "  plan\n  the  release ", timestamp: 1000 } },
        {
          message_id: "1",
          message: {
            role: "assistant",
            content: [
              { type: "toolCall", id: "c1", name: "bash", arguments: { command: "ls" } },
              { type: "text", text: long },
            ],
            timestamp: 2000,
          } as AgentMessage,
        },
        { message_id: null, message: { role: "bashExecution", command: "ls", output: "a", exitCode: 0 } },
        { message_id: null, message: { role: "user", steering: true, content: "faster", timestamp: 0 } },
      ],
    };
    const rows = items(state);
    const outline = transcriptOutline(state, rows);
    expect(outline.map(({ row, message, role, at, steering }) => [row, message, role, at, steering])).toEqual([
      [0, 0, "user", 1000, false],
      [1, 1, "assistant", 2000, false],
      [2, 2, "record", undefined, false],
      [3, 3, "user", undefined, true],
    ]);
    expect(outline[0]?.text).toBe("plan the release");
    expect([...(outline[1]?.text ?? "")].length).toBe(200);
    expect(outline[1]?.text.endsWith("…")).toBe(true);
    // The same rows and transcript: the same outline.
    expect(transcriptOutline(state, rows)).toBe(outline);
  });
});

describe("row height estimates", () => {
  // spec: UI-042
  test("estimates reflect prose length, narrow phone wrapping, code blocks, strips, images, notices and day marks", async () => {
    const { estimateRowHeight } = await import("../../src/vm/transcript.ts");
    const longProse = Array.from(
      { length: 16 },
      (_, i) =>
        `Paragraph ${i + 1}: keeping mobile scroll estimates closely proportional to wrapped line count prevents deferred hold offsets from drifting on narrow phone screens.`,
    ).join("\n\n");
    const codeBlock = [
      "Here is the patch:",
      "",
      "```ts",
      ...Array.from({ length: 24 }, (_, i) => `const line${i} = computeSomething(${i});`),
      "```",
    ].join("\n");
    const state: ThreadState = {
      ...emptyThreadState(),
      transcript: [
        { message_id: null, message: { role: "user", content: "short", timestamp: local(12, 9) } },
        { message_id: "1", message: { role: "assistant", content: [{ type: "text", text: longProse }] } },
        { message_id: "2", message: { role: "assistant", content: [{ type: "text", text: codeBlock }] } },
        {
          message_id: "3",
          message: {
            role: "assistant",
            content: [
              { type: "thinking", thinking: "checking" },
              { type: "toolCall", id: "t1", name: "bash", arguments: { command: "ls" } },
              { type: "toolCall", id: "t2", name: "read", arguments: { path: "a.ts" } },
            ],
          },
        },
        {
          message_id: null,
          message: {
            role: "user",
            content: [
              { type: "image", mimeType: "image/png", data: "AQID" },
              { type: "text", text: "screenshot" },
            ],
            timestamp: local(13, 9),
          },
        },
        { message_id: null, message: { role: "custom", display: false, content: "hidden" } },
      ],
      notices: [{ position: 6, frame: { type: "unknown", data: { type: "note" } } }],
      streaming: {
        message_id: "live",
        message: { role: "assistant", content: [{ type: "text", text: "Streaming line one\n\nStreaming line two" }] },
      },
    };
    const squareRows = items(state, "squares");
    const [shortRow, longRow, codeRow, stripRow, imageRow, systemRow, noticeRow, streamRow] = squareRows;
    if (!shortRow || !longRow || !codeRow || !stripRow || !imageRow || !systemRow || !noticeRow || !streamRow) {
      throw new Error("expected all row kinds");
    }
    const phoneShort = estimateRowHeight(state, shortRow, 390);
    const phoneLong = estimateRowHeight(state, longRow, 390);
    const desktopLong = estimateRowHeight(state, longRow, 1280);
    const phoneCode = estimateRowHeight(state, codeRow, 390);
    const phoneStrip = estimateRowHeight(state, stripRow, 390);
    const phoneImage = estimateRowHeight(state, imageRow, 390);
    const phoneSystem = estimateRowHeight(state, systemRow, 390);
    const phoneNotice = estimateRowHeight(state, noticeRow, 390);
    const phoneStream = estimateRowHeight(state, streamRow, 390);

    // Narrow phone wraps prose taller than wide desktop; long prose is far taller than short user prompts or strips.
    expect(phoneShort).toBeGreaterThan(40);
    expect(phoneShort).toBeLessThan(120);
    expect(phoneLong).toBeGreaterThan(700);
    expect(phoneLong).toBeGreaterThan(desktopLong);
    // Code block height scales with its 24 code lines rather than collapsing to 120 px.
    expect(phoneCode).toBeGreaterThan(450);
    // Compact activity strip in squares mode stays short (especially when continuing a turn).
    expect(phoneStrip).toBeGreaterThan(20);
    expect(phoneStrip).toBeLessThan(70);
    // Image + day separator > plain short prompt.
    expect(phoneImage).toBeGreaterThan(260);
    expect(phoneSystem).toBeGreaterThan(20);
    expect(phoneNotice).toBeGreaterThan(20);
    expect(phoneStream).toBeGreaterThan(phoneStrip);

    // Full detail shows tool cards + thinking row instead of one compact strip.
    const fullRows = items(state, "full");
    const fullWorkRow = fullRows.find((row) => row.key === "m3");
    expect(fullWorkRow).toBeDefined();
    if (fullWorkRow) {
      expect(estimateRowHeight(state, fullWorkRow, 390)).toBeGreaterThan(phoneStrip);
    }

    // Cover narration thinking, redacted thinking, images, consecutive reads, errors, records, empty text and missing rows.
    const edgeState: ThreadState = {
      ...emptyThreadState(),
      transcript: [
        { message_id: null, message: { role: "user", content: [{ type: "text", text: "   " }] } },
        {
          message_id: "e1",
          message: {
            role: "assistant",
            errorMessage: "rate limited",
            content: [
              { type: "thinking", thinking: "   " },
              { type: "thinking", thinking: "narrating progress", narration: true },
              { type: "redactedThinking" },
              { type: "image", mimeType: "image/png", data: "AQID" },
              { type: "toolCall", id: "r1", name: "read", arguments: { path: "a.ts" } },
              { type: "toolCall", id: "r2", name: "read", arguments: { path: "b.ts" } },
              { type: "text", text: "   \n  " },
            ],
          },
        },
        { message_id: null, message: { role: "bashExecution", command: "ls", output: "ok", exitCode: 0 } },
      ],
    };
    const edgeRows = items(edgeState, "full");
    for (const row of edgeRows) {
      expect(estimateRowHeight(edgeState, row, 390)).toBeGreaterThan(20);
    }
    const missingRow: Item = {
      key: "missing",
      kind: { type: "message", index: 999, continues: false, day: undefined, joined: [], live: false },
      detail: "full",
    };
    expect(estimateRowHeight(edgeState, missingRow, 390)).toBeGreaterThan(20);
    const noStreamRow: Item = { key: "live", kind: { type: "streaming", continues: true }, detail: "squares" };
    expect(estimateRowHeight(edgeState, noStreamRow, 390)).toBeGreaterThan(20);
  });

  // spec: UI-042
  test("never reads offscreen tool payloads and scales cleanly for huge messages", async () => {
    const { estimateRowHeight } = await import("../../src/vm/transcript.ts");
    let reads = 0;
    const huge = "word ".repeat(40_000);
    const smaller = "word ".repeat(4_000);
    const state: ThreadState = {
      ...emptyThreadState(),
      transcript: [
        {
          message_id: "1",
          message: {
            role: "assistant",
            content: [
              {
                type: "toolCall",
                id: "c",
                name: "bash",
                arguments: {
                  get command() {
                    reads++;
                    return "ls";
                  },
                },
              },
            ],
          },
        },
        { message_id: null, message: { role: "user", content: smaller } },
        { message_id: null, message: { role: "user", content: huge } },
      ],
    };
    const rows = items(state, "full");
    for (const row of rows) {
      expect(estimateRowHeight(state, row, 390)).toBeGreaterThan(0);
    }
    expect(reads).toBe(0);
    const smallEst = estimateRowHeight(state, rows[1] as Item, 390);
    const hugeEst = estimateRowHeight(state, rows[2] as Item, 390);
    expect(hugeEst).toBeGreaterThan(smallEst * 5);
  });
});
