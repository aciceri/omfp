/** Example tests for every event kind the reducer handles (TST-010), on pi's events and the daemon's. */

import { describe, expect, test } from "bun:test";
import {
  type AgentMessage,
  type AssistantContent,
  type BackgroundJob,
  emptyThreadState,
  type JobState,
  type JsonObject,
  type JsonValue,
  type NoticeFrame,
  reduce,
  replay,
  type ThreadEvent,
  type ThreadState,
} from "../src/index.ts";
import {
  assistantMessage,
  assistantText,
  conversation,
  deepFreeze,
  event,
  messageText,
  pi,
  streamingText,
  update,
  userMessage,
} from "./helpers.ts";

function messageStart(message: JsonValue): ThreadEvent {
  return pi({ type: "message_start", message });
}

function messageEnd(message: JsonValue): ThreadEvent {
  return pi({ type: "message_end", message });
}

/** An empty assistant message starting to stream at `timestamp`. */
function pending(timestamp = 2): JsonObject {
  return { role: "assistant", content: [], stopReason: "pending", timestamp };
}

function processEvent(state: JsonValue): ThreadEvent {
  return event({ kind: "process", state });
}

function dialog(request: JsonObject): ThreadEvent {
  return event({ kind: "interaction", request });
}

function presentation(request: JsonObject): ThreadEvent {
  return event({ kind: "presentation", request });
}

function select(id: string): ThreadEvent {
  return dialog({ id, method: "select", title: "Pick", options: ["a", "b"] });
}

function interactionIds(state: ThreadState): string[] {
  return state.interactions.map((request) => request.id);
}

function transcriptTexts(state: ThreadState): string[] {
  return state.transcript.map((entry) => messageText(entry.message));
}

function history(messages: JsonValue[]): ThreadEvent {
  return event({ kind: "history", session: { session_id: "s1", resumed: true }, messages });
}

function firstBlock(state: ThreadState): AssistantContent | undefined {
  return state.streaming?.message.content?.[0];
}

describe("reducer", () => {
  // spec: ARC-006
  test("a new thread is stopped, settled and empty", () => {
    const state = emptyThreadState();
    expect(state.process).toEqual({ state: "stopped" });
    expect(state.settled).toBe(true);
    expect(state.transcript).toEqual([]);
    expect(state.streaming).toBeNull();
    expect(replay([])).toEqual(state);
  });

  // spec: ARC-006, TST-010, DMN-043
  test("a whole prompt folds into its transcript, tool run, job and notices", () => {
    const state = replay(conversation());
    expect(state.settled).toBe(true);
    expect(state.streaming).toBeNull();
    expect(transcriptTexts(state)).toEqual(["build it", "Building.", "", "also test", "Done."]);
    expect(state.transcript.map((entry) => entry.message_id)).toEqual([null, "10", null, null, "13"]);
    expect(state.tools).toEqual([
      {
        tool_call_id: "call_1",
        tool_name: "bash",
        args: { command: "make" },
        intent: null,
        status: "succeeded",
        partial_result: {
          content: [{ type: "text", text: "ok" }],
          details: { async: { state: "completed", jobId: "bg_1" } },
        },
        preview: null,
        result: {
          content: [{ type: "text", text: "Background job bg_1 started" }],
          details: { async: { state: "running", jobId: "bg_1" } },
        },
        background: { job_id: "bg_1", state: "completed", output: "ok", exit_code: null },
      },
    ]);
    expect(state.queue).toEqual({ steering: [], follow_up: [] });
    expect(state.notices.map(({ position, frame }) => [position, frame.type])).toEqual([
      [3, "auto_retry_start"],
      [3, "auto_retry_end"],
      [4, "compaction_start"],
      [4, "compaction_end"],
    ]);
  });

  // spec: TST-010, DMN-032
  test("history replaces the transcript and binds the session", () => {
    const state = replay([
      messageEnd(userMessage("old")),
      messageStart(pending()),
      history([userMessage("q"), assistantMessage("a", 7)]),
    ]);
    expect(transcriptTexts(state)).toEqual(["q", "a"]);
    expect(state.transcript.map((entry) => entry.message_id)).toEqual([null, "7"]);
    expect(state.streaming).toBeNull();
    expect(state.session).toEqual({ session_id: "s1", resumed: true });
  });

  // spec: DMN-1065
  test("a history after a navigation shows the other branch: the left branch's tool runs go", () => {
    const call = (id: string): JsonObject => ({
      role: "assistant",
      content: [{ type: "toolCall", id, name: "bash", arguments: { command: id } }],
      stopReason: "toolUse",
      timestamp: id === "kept" ? 3 : 5,
    });
    const ran = (id: string, end: boolean): ThreadEvent[] => [
      messageEnd(call(id)),
      pi({ type: "tool_execution_start", toolCallId: id, toolName: "bash", args: { command: id } }),
      ...(end
        ? [
            pi({
              type: "tool_execution_end",
              toolCallId: id,
              toolName: "bash",
              result: { content: [] },
              isError: false,
            }),
          ]
        : []),
    ];
    const before = replay([
      messageEnd(userMessage("q")),
      ...ran("kept", true),
      ...ran("left", true),
      ...ran("live", false),
      messageEnd(userMessage("on the left branch", 6)),
    ]);
    const after = reduce(before, history([userMessage("q"), call("kept")]));
    expect(transcriptTexts(after)).toEqual(["q", ""]);
    expect(after.tools.map((run) => run.tool_call_id)).toEqual(["kept", "live"]);
    // A history of the same branch (a restart) keeps every run.
    const same = replay([...ran("kept", true)]);
    expect(reduce(same, history([call("kept")])).tools).toBe(same.tools);
  });

  // spec: DMN-1066
  test("the user's shell command ends as a bashExecution message of the transcript", () => {
    const bash = { role: "bashExecution", command: "ls", output: "a\n", exitCode: 0, cancelled: false, timestamp: 9 };
    const state = replay([messageEnd(userMessage("hi")), messageEnd(bash)]);
    expect(state.transcript.at(-1)).toEqual({ message_id: null, message: bash as AgentMessage });
    expect(state.notices).toEqual([]);
  });

  // spec: TST-010
  test("process state follows process events", () => {
    const state = replay([processEvent({ state: "starting" }), processEvent({ state: "running" })]);
    expect(state.process).toEqual({ state: "running" });
  });

  // spec: TST-010
  test("agent_start unsettles and only agent_settled settles", () => {
    const busy = replay([processEvent({ state: "running" }), pi({ type: "agent_start" })]);
    expect(busy.settled).toBe(false);
    // `agent_end` ends one run, but a retry or a queued follow-up may still follow.
    const ended = reduce(busy, pi({ type: "agent_end", messages: [], willRetry: true }));
    expect(ended.settled).toBe(false);
    expect(reduce(ended, pi({ type: "agent_settled", aborted: false })).settled).toBe(true);
  });

  // spec: TST-010, DMN-035
  test("leaving running settles and cancels pending interactions", () => {
    const running = [
      processEvent({ state: "running" }),
      pi({ type: "agent_start" }),
      select("ui-1"),
      messageStart(pending()),
    ];
    const failed = replay([...running, processEvent({ state: "failed", message: "exited", exit_code: 1 })]);
    expect(failed.settled).toBe(true);
    expect(failed.interactions).toEqual([]);
    expect(failed.streaming).toBeNull();
    expect(failed.process).toEqual({ state: "failed", message: "exited", exit_code: 1 });

    const left = replay([...running, processEvent({ state: "stopped" })]);
    expect(left.settled).toBe(true);
    expect(left.interactions).toEqual([]);

    const restarting = replay([...running, processEvent({ state: "starting" })]);
    expect(restarting.settled).toBe(false);
    expect(interactionIds(restarting)).toEqual(["ui-1"]);
  });

  // spec: TST-010, DMN-035
  test("leaving running interrupts in-flight tool runs and cancels running background jobs; agent_settled keeps background jobs alive", () => {
    const startedEdit = pi({
      type: "tool_execution_start",
      toolCallId: "e1",
      toolName: "edit",
      args: { path: "a.ts" },
    });
    const editPreview = pi({
      type: "tool_execution_update",
      toolCallId: "e1",
      toolName: "edit",
      args: { path: "a.ts" },
      partialResult: { details: { editPreview: { diff: "+1" } } },
    });
    const doneRun = [
      pi({ type: "tool_execution_start", toolCallId: "ok", toolName: "bash", args: { command: "true" } }),
      pi({
        type: "tool_execution_end",
        toolCallId: "ok",
        toolName: "bash",
        result: { content: [] },
        isError: false,
      }),
    ];
    const bgRun = [
      pi({ type: "tool_execution_start", toolCallId: "bg", toolName: "job_start", args: { command: "make" } }),
      pi({
        type: "tool_execution_end",
        toolCallId: "bg",
        toolName: "job_start",
        isError: false,
        result: {
          content: [{ type: "text", text: "started" }],
          details: { async: { state: "running", jobId: "j1" } },
        },
      }),
    ];
    const live = replay([
      processEvent({ state: "running" }),
      pi({ type: "agent_start" }),
      ...doneRun,
      ...bgRun,
      startedEdit,
      editPreview,
    ]);
    expect(live.tools.map((run) => [run.tool_call_id, run.status, run.background?.state ?? null])).toEqual([
      ["ok", "succeeded", null],
      ["bg", "succeeded", "running"],
      ["e1", "running", null],
    ]);
    expect(live.tools[2]?.preview).not.toBeNull();

    // Settling interrupts any unanswered foreground tool run, clears its preview, and lets background jobs keep running.
    const settled = reduce(live, pi({ type: "agent_settled", aborted: true }));
    expect(settled.tools.map((run) => [run.tool_call_id, run.status, run.background?.state ?? null])).toEqual([
      ["ok", "succeeded", null],
      ["bg", "succeeded", "running"],
      ["e1", "interrupted", null],
    ]);
    expect(settled.tools[2]?.preview).toBeNull();
    // Settling again when nothing foreground is in flight preserves the tools array identity.
    expect(reduce(settled, pi({ type: "agent_settled", aborted: false })).tools).toBe(settled.tools);

    // Stopping or failing the process also cancels running background jobs and interrupts pending runs.
    const withPending: ThreadState = {
      ...live,
      tools: [
        ...live.tools,
        {
          tool_call_id: "p1",
          tool_name: "bash",
          args: null,
          intent: null,
          status: "pending",
          partial_result: null,
          preview: null,
          result: null,
          background: null,
        },
      ],
    };
    const stopped = reduce(withPending, processEvent({ state: "stopped" }));
    expect(stopped.tools.map((run) => [run.tool_call_id, run.status, run.background?.state ?? null])).toEqual([
      ["ok", "succeeded", null],
      ["bg", "succeeded", "cancelled"],
      ["e1", "interrupted", null],
      ["p1", "interrupted", null],
    ]);
    expect(stopped.tools[2]?.preview).toBeNull();
    // Stopping again when nothing is running preserves the tools array identity.
    expect(reduce(stopped, processEvent({ state: "failed", message: "gone" })).tools).toBe(stopped.tools);
  });

  // spec: TST-010, DMN-043
  test("message_end appends every finished message", () => {
    const state = replay([
      messageStart(userMessage("hi")),
      messageEnd(userMessage("hi")),
      messageEnd(assistantMessage("hello")),
      messageEnd({ role: "custom", customType: "note", content: "n", display: true, timestamp: 3 }),
    ]);
    expect(state.transcript.map((entry) => entry.message.role)).toEqual(["user", "assistant", "custom"]);
    expect(transcriptTexts(state).slice(0, 2)).toEqual(["hi", "hello"]);
  });

  // spec: TST-010, DMN-043
  test("agent_end messages are not the transcript", () => {
    const state = replay([pi({ type: "agent_end", messages: [userMessage("x")], willRetry: false })]);
    expect(state.transcript).toEqual([]);
  });

  // spec: TST-010
  test("message_start begins streaming only for assistant messages", () => {
    expect(replay([messageStart(userMessage("u"))]).streaming).toBeNull();
    const state = replay([messageStart(pending(5))]);
    expect(state.streaming).toEqual({ message_id: "5", message: pending(5) as never });
  });

  // spec: TST-010
  test("text deltas rebuild the block and the end is authoritative", () => {
    const base = [
      messageStart(pending()),
      update({ type: "text_start", contentIndex: 0, block: { type: "text", text: "" } }),
      update({ type: "text_delta", contentIndex: 0, delta: "Hel" }),
      update({ type: "text_delta", contentIndex: 0, delta: "lo" }),
    ];
    expect(streamingText(replay(base))).toBe("Hello");
    const ended = replay([...base, update({ type: "text_end", contentIndex: 0, content: "Hello!" })]);
    expect(streamingText(ended)).toBe("Hello!");
  });

  // spec: TST-010
  test("thinking deltas rebuild the block, keeping the opened block's fields", () => {
    const state = replay([
      messageStart(pending()),
      update({ type: "thinking_start", contentIndex: 0, block: { type: "thinking", thinking: "", redacted: false } }),
      update({ type: "thinking_delta", contentIndex: 0, delta: "hmm" }),
      update({ type: "thinking_end", contentIndex: 0, content: "hmm." }),
    ]);
    expect(firstBlock(state)).toEqual({ type: "thinking", thinking: "hmm.", redacted: false });
  });

  // spec: TST-010
  test("toolcall deltas accumulate argument JSON until the end", () => {
    const call: JsonObject = { type: "toolCall", id: "c1", name: "write", arguments: { path: "a" } };
    const streaming = replay([
      messageStart(pending()),
      update({
        type: "toolcall_start",
        contentIndex: 0,
        block: { type: "toolCall", id: "c1", name: "write", arguments: {} },
      }),
      update({ type: "toolcall_delta", contentIndex: 0, delta: '{"pa' }),
      update({ type: "toolcall_delta", contentIndex: 0, delta: 'th":"a"' }),
    ]);
    expect(firstBlock(streaming)).toEqual({
      type: "toolCall",
      id: "c1",
      name: "write",
      arguments: {},
      partialArgs: '{"path":"a"',
    });
    expect<unknown>(
      firstBlock(reduce(streaming, update({ type: "toolcall_end", contentIndex: 0, toolCall: call }))),
    ).toEqual(call);
  });

  // spec: TST-010
  test("an unstripped update opens its block from pi's partial message", () => {
    const partial = { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "ls", arguments: {} }] };
    const state = replay([
      messageStart(pending()),
      pi({
        type: "message_update",
        message: partial,
        assistantMessageEvent: { type: "toolcall_start", contentIndex: 0, partial },
      }),
    ]);
    expect(firstBlock(state)).toEqual({ type: "toolCall", id: "c1", name: "ls", arguments: {}, partialArgs: "" });
  });

  // spec: TST-010
  test("deltas without message_start begin a streaming message", () => {
    const state = replay([
      update({ type: "text_start", contentIndex: 0 }),
      update({ type: "text_delta", contentIndex: 0, delta: "x" }),
    ]);
    expect(streamingText(state)).toBe("x");
    expect(state.streaming?.message_id).toBeNull();
  });

  // spec: TST-010
  test("start, done, error and deltas for missing or mismatched blocks change nothing", () => {
    const base = deepFreeze(
      replay([messageStart(pending()), update({ type: "text_start", contentIndex: 0, block: { type: "text" } })]),
    );
    for (const assistantEvent of [
      { type: "start" },
      { type: "done", reason: "stop" },
      { type: "error", reason: "aborted" },
      { type: "text_delta", contentIndex: 3, delta: "x" },
      { type: "thinking_delta", contentIndex: 0, delta: "x" },
      { type: "text_delta", contentIndex: -1, delta: "x" },
    ]) {
      expect(reduce(base, update(assistantEvent))).toBe(base);
    }
  });

  // spec: TST-010
  test("an assistant message_end ends streaming with the streamed id; injected messages do not", () => {
    const state = replay([
      messageStart(pending(4)),
      update({ type: "text_start", contentIndex: 0 }),
      update({ type: "text_delta", contentIndex: 0, delta: "half" }),
      messageEnd({ role: "custom", customType: "note", content: "n", display: true, timestamp: 5 }),
    ]);
    expect(streamingText(state)).toBe("half");
    const ended = reduce(state, messageEnd({ ...assistantMessage("final"), timestamp: 99 }));
    expect(ended.streaming).toBeNull();
    expect(ended.transcript.at(-1)?.message_id).toBe("4");
    expect(assistantText(ended.transcript.at(-1)?.message as never)).toBe("final");
  });

  // spec: PRT-100
  test("a background job lives on after the call ends", () => {
    const frame = (type: string, state: string, text: string, exitCode?: number): ThreadEvent => {
      const details: JsonObject = { async: { state, jobId: "bg_1" } };
      if (exitCode !== undefined) {
        details.exitCode = exitCode;
      }
      const result = { content: [{ type: "text", text }], details };
      return pi(
        type === "tool_execution_end"
          ? { type, toolCallId: "t1", toolName: "bash", result, isError: false }
          : { type, toolCallId: "t1", toolName: "bash", args: {}, partialResult: result },
      );
    };
    const job = (state: JobState, output: string, exitCode: number | null = null): BackgroundJob => ({
      job_id: "bg_1",
      state,
      output: output === "" ? null : output,
      exit_code: exitCode,
    });
    const start = pi({ type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: { command: "make" } });
    const started = [start, frame("tool_execution_end", "running", "Background job bg_1 started")];
    expect(replay(started).tools[0]?.status).toBe("succeeded");
    // The start result's text is the tool's notice to the model, not the job's output.
    expect(replay(started).tools[0]?.background).toEqual(job("running", ""));
    const building = [...started, frame("tool_execution_update", "running", "building")];
    expect(replay(building).tools[0]?.background).toEqual(job("running", "building"));
    const done = replay([...building, frame("tool_execution_update", "completed", "built", 0)]);
    expect(done.tools[0]?.background).toEqual(job("completed", "built", 0));
    expect(done.tools[0]?.status).toBe("succeeded");
    // A job result that comes before the call's end is newer than the start result.
    const raced = replay([
      start,
      frame("tool_execution_update", "running", "early"),
      frame("tool_execution_end", "running", "Background job bg_1 started"),
    ]);
    expect(raced.tools[0]?.background).toEqual(job("running", "early"));
    expect(replay([frame("tool_execution_update", "failed", "boom", 2)]).tools[0]?.background).toEqual(
      job("failed", "boom", 2),
    );
    expect(replay([frame("tool_execution_update", "cancelled", "stopped")]).tools[0]?.background).toEqual(
      job("cancelled", "stopped"),
    );
    expect(replay([frame("tool_execution_update", "paused", "x")]).tools[0]?.background).toBeNull();
  });

  // spec: TST-010
  test("tool runs follow execution events", () => {
    const state = replay([
      pi({ type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: { cmd: "ls" } }),
      pi({ type: "tool_execution_start", toolCallId: "t2", toolName: "read", args: {} }),
      pi({ type: "tool_execution_update", toolCallId: "t1", toolName: "bash", args: {}, partialResult: { out: "a" } }),
      pi({ type: "tool_execution_update", toolCallId: "t1", toolName: "bash", args: {}, partialResult: { out: "ab" } }),
      pi({
        type: "tool_execution_end",
        toolCallId: "t1",
        toolName: "bash",
        result: { out: "abc" },
        isError: false,
        durationMs: 3,
      }),
      pi({ type: "tool_execution_end", toolCallId: "t2", toolName: "read", result: "nope", isError: true }),
    ]);
    expect(state.tools.map((run) => run.tool_call_id)).toEqual(["t1", "t2"]);
    expect(state.tools[0]).toEqual({
      tool_call_id: "t1",
      tool_name: "bash",
      args: {},
      intent: null,
      status: "succeeded",
      partial_result: { out: "ab" },
      preview: null,
      result: { out: "abc" },
      background: null,
    });
    expect(state.tools[1]?.status).toBe("failed");
    expect(state.tools[1]?.result).toBe("nope");
  });

  // spec: UI-055
  test("the latest edit preview replaces the previous one and only lives until the result", () => {
    const call = { toolCallId: "edit_1", toolName: "edit" };
    const update = (editPreview: JsonValue) =>
      pi({ type: "tool_execution_update", ...call, partialResult: { content: [], details: { editPreview } } });
    const start = pi({ type: "tool_execution_start", ...call, args: { path: "plan.txt" } });
    const diff = update({ diff: "+1 a" });
    const error = update({ error: "does not match" });
    expect(replay([start, diff]).tools[0]?.preview).toEqual({
      files: [{ path: "plan.txt", diff: "+1 a", format: "pi" }],
    });
    expect(replay([start, diff, error]).tools[0]?.preview).toEqual({
      files: [{ path: "plan.txt", error: "does not match" }],
    });
    const end = pi({ type: "tool_execution_end", ...call, result: { details: { diff: "+1 b" } }, isError: false });
    expect(replay([start, diff, error, end, diff]).tools[0]).toMatchObject({
      status: "succeeded",
      preview: null,
      partial_result: null,
      result: { details: { diff: "+1 b" } },
    });
  });

  // spec: TST-010
  test("tool events for unknown runs create them", () => {
    const state = replay([
      pi({ type: "tool_execution_update", toolCallId: "u", toolName: "bash", partialResult: 1 }),
      pi({ type: "tool_execution_end", toolCallId: "e", toolName: "bash", result: 2, isError: false }),
    ]);
    expect(state.tools[0]?.status).toBe("running");
    expect(state.tools[0]?.partial_result).toBe(1);
    expect(state.tools[1]?.status).toBe("succeeded");
    expect(state.tools[1]?.result).toBe(2);
  });

  // spec: TST-010, TST-011
  test("the queue equals the last queue_update", () => {
    const state = replay([
      pi({ type: "queue_update", steering: ["s1"], followUp: ["f1", "f2"] }),
      pi({ type: "queue_update", steering: [], followUp: ["f2"] }),
    ]);
    expect(state.queue).toEqual({ steering: [], follow_up: ["f2"] });
  });

  // spec: TST-010, DMN-050
  test("dialogs become pending interactions in order", () => {
    const state = replay([
      select("1"),
      dialog({ id: "2", method: "confirm", title: "Sure?", message: "Really" }),
      dialog({ id: "3", method: "input", title: "Name", placeholder: "you", secret: true }),
      dialog({ id: "4", method: "editor", title: "Edit", prefill: "x" }),
      dialog({ id: "5", method: "ask", questions: [{ id: "q", question: "Q?", options: [{ label: "a" }] }] }),
      dialog({ id: "6", method: "form", html: "<form><booldeck></booldeck></form>" }),
    ]);
    expect(interactionIds(state)).toEqual(["1", "2", "3", "4", "5", "6"]);
    // Decoded: the ask question's `multi` defaults to `false`.
    expect(state.interactions[4]).toEqual({
      id: "5",
      method: "ask",
      questions: [{ id: "q", question: "Q?", options: [{ label: "a" }], multi: false }],
    });
  });

  // spec: TST-010, DMN-050
  test("a select keeps its selection fields", () => {
    const fields = {
      id: "s",
      method: "select",
      title: "Pick",
      options: ["a", "b", "Done"],
      optionDetails: [{ description: "first" }],
      initialIndex: 1,
      selectionMarker: "checkbox",
      checkedIndices: [0],
      markableCount: 2,
      timeout: 5000,
    };
    expect(replay([dialog(fields)]).interactions).toEqual([fields as never]);
  });

  // spec: TST-010, DMN-051
  test("interaction_resolved closes the matching dialog", () => {
    const state = replay([
      select("1"),
      select("2"),
      event({ kind: "interaction_resolved", id: "1", resolution: { by: "client", client: "web" } }),
    ]);
    expect(interactionIds(state)).toEqual(["2"]);
  });

  // spec: TST-010, DMN-052
  test("interaction_cancelled closes the dialog the agent withdrew", () => {
    const state = replay([select("1"), select("2"), event({ kind: "interaction_cancelled", id: "2" })]);
    expect(interactionIds(state)).toEqual(["1"]);
    expect(reduce(state, event({ kind: "interaction_cancelled", id: "nope" }))).toBe(state);
  });

  // spec: TST-010, DMN-053
  test("presentation requests update the presentation state", () => {
    const state = replay([
      presentation({ id: "1", method: "setStatus", statusKey: "git", statusText: "clean" }),
      presentation({ id: "2", method: "setStatus", statusKey: "tmp", statusText: "x" }),
      presentation({ id: "3", method: "setStatus", statusKey: "tmp" }),
      presentation({
        id: "4",
        method: "setWidget",
        widgetKey: "w",
        widgetLines: ["l1", "l2"],
        widgetPlacement: "belowEditor",
      }),
      presentation({ id: "5", method: "setWidget", widgetKey: "gone", widgetLines: ["x"] }),
      presentation({ id: "6", method: "setWidget", widgetKey: "gone" }),
      presentation({ id: "7", method: "setTitle", title: "My thread" }),
      presentation({ id: "8", method: "set_editor_text", text: "draft" }),
      presentation({ id: "9", method: "notify", message: "hello", notifyType: "warning" }),
      presentation({ id: "10", method: "open_url", url: "https://example.test/login" }),
    ]);
    const shown = state.presentation;
    expect(shown.statuses).toEqual({ git: "clean" });
    expect(shown.widgets).toEqual({ w: { lines: ["l1", "l2"], placement: "belowEditor" } });
    expect(shown.title).toBe("My thread");
    expect(shown.editor_text).toBe("draft");
    expect(shown.notifications).toEqual([{ id: "9", message: "hello", notifyType: "warning" }]);
    expect(shown.open_url).toEqual({ id: "10", url: "https://example.test/login" });
    expect(state.interactions).toEqual([]);
  });

  // spec: TST-010
  test("commands replace the commands", () => {
    const state = replay([
      event({ kind: "commands", commands: [{ name: "old", source: "extension" }] }),
      event({ kind: "commands", commands: [{ name: "new", source: "prompt", description: "d" }] }),
    ]);
    expect(state.commands).toEqual([{ name: "new", source: "prompt", description: "d" }]);
  });

  // spec: TST-010, PRT-057
  test("todo phases are the last committed todo result of the transcript", () => {
    const todo = (id: string, op: string, isError: boolean, tasks: JsonValue[]): JsonObject => ({
      role: "toolResult",
      toolCallId: id,
      toolName: "todo",
      isError,
      timestamp: 0,
      content: [{ type: "text", text: "list" }],
      details: { op, phases: [{ name: "Tasks", tasks }] },
    });
    const read = { content: "Read", status: "completed" };
    const fix = { content: "Fix", status: "in_progress" };
    const contents = (state: ThreadState) =>
      state.todo_phases.flatMap((phase) => phase.tasks.map((task) => [task.content, task.status]));
    const state = replay([
      messageEnd(todo("t1", "init", false, [read, fix])),
      // A failed call and a `view` commit nothing.
      messageEnd(todo("t2", "done", true, [])),
      messageEnd(todo("t3", "view", false, [])),
    ]);
    expect(contents(state)).toEqual([
      ["Read", "completed"],
      ["Fix", "in_progress"],
    ]);
    // History recomputes them from the restored branch.
    expect(contents(reduce(state, history([todo("h1", "init", false, [read]), userMessage("again")])))).toEqual([
      ["Read", "completed"],
    ]);
    expect(reduce(state, history([userMessage("before the list")])).todo_phases).toEqual([]);
  });

  // spec: TST-010, UI-043, DMN-042
  test("noteworthy events become positioned notices", () => {
    const state = replay([
      pi({ type: "compaction_start", reason: "threshold" }),
      messageEnd(userMessage("hi")),
      pi({ type: "compaction_end", reason: "threshold", aborted: false, willRetry: false }),
      pi({ type: "compaction_start", reason: "manual" }),
      pi({ type: "compaction_end", reason: "manual", aborted: true, willRetry: false, errorMessage: "stop" }),
      pi({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 10, errorMessage: "429" }),
      pi({ type: "auto_retry_end", success: false, attempt: 3, finalError: "429" }),
      event({ kind: "extension_error", error: { extensionPath: "/x.ts", event: "e", error: "bad" } }),
      pi({ type: "brand_new_event", x: 1 }),
      event({ kind: "unknown", raw: { weird: true } }),
    ]);
    expect(state.notices.map((notice) => notice.frame.type)).toEqual([
      "compaction_start",
      "compaction_end",
      "compaction_start",
      "compaction_end",
      "auto_retry_start",
      "auto_retry_end",
      "extension_error",
      "unknown",
      "unknown",
    ]);
    expect(state.notices.map((notice) => notice.position)).toEqual([0, 1, 1, 1, 1, 1, 1, 1, 1]);
    const frames: NoticeFrame[] = [
      { type: "compaction_end", data: { reason: "manual", aborted: true, willRetry: false, errorMessage: "stop" } },
      { type: "auto_retry_start", data: { attempt: 1, maxAttempts: 3, delayMs: 10, errorMessage: "429" } },
      { type: "auto_retry_end", data: { success: false, attempt: 3, finalError: "429" } },
      { type: "extension_error", data: { extensionPath: "/x.ts", event: "e", error: "bad" } },
      { type: "unknown", data: { type: "brand_new_event", x: 1 } },
      { type: "unknown", data: { weird: true } },
    ];
    expect(state.notices.slice(3).map((notice) => notice.frame)).toEqual(frames);
  });

  // spec: TST-010, UI-1244
  test("an automatic compaction's end keeps the sizes and summary of pi's result", () => {
    const result = { summary: "## Goal", firstKeptEntryId: "e7", tokensBefore: 182_000, estimatedTokensAfter: 21_500 };
    const state = replay([
      pi({ type: "compaction_start", reason: "overflow" }),
      pi({
        type: "compaction_end",
        reason: "overflow",
        result: { ...result, usage: { input: 1, output: 2 } },
        aborted: false,
        willRetry: true,
      }),
    ]);
    expect(state.notices.at(-1)?.frame).toEqual({
      type: "compaction_end",
      data: { reason: "overflow", result, aborted: false, willRetry: true },
    });
  });

  // spec: TST-010
  test("history drops notices placed in the previous transcript", () => {
    const state = replay([pi({ type: "compaction_start", reason: "manual" }), history([])]);
    expect(state.notices).toEqual([]);
  });

  // spec: TST-010, PRT-120
  test("command output and open_url become notices that survive history", () => {
    const state = replay([
      messageEnd(userMessage("hi")),
      pi({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 10, errorMessage: "dropped" }),
      event({ kind: "command_output", text: "Reloaded init.ts" }),
      messageEnd(assistantMessage("done")),
      presentation({ id: "10", method: "open_url", url: "https://example.test/login", instructions: "Paste" }),
      // A restart resumes a shorter branch: positions past its end move to its end.
      history([userMessage("hi")]),
    ]);
    const kept: NoticeFrame[] = [
      { type: "command_output", data: { text: "Reloaded init.ts" } },
      { type: "open_url", data: { id: "10", url: "https://example.test/login", instructions: "Paste" } },
    ];
    expect(state.notices.map((notice) => notice.frame)).toEqual(kept);
    expect(state.notices.map((notice) => notice.position)).toEqual([1, 1]);
    expect(state.presentation.open_url?.url).toBe("https://example.test/login");
  });

  // spec: TST-010
  test("pi events the reducer does not need leave the state unchanged", () => {
    const base = deepFreeze(replay([processEvent({ state: "running" }), messageEnd(userMessage("hi"))]));
    for (const value of [
      { type: "agent_end", messages: [], willRetry: false },
      { type: "turn_start" },
      { type: "turn_end", message: userMessage("x"), toolResults: [] },
      { type: "entry_appended", entry: { type: "message", id: "e" } },
      { type: "session_info_changed", name: "n" },
      { type: "thinking_level_changed", level: "high" },
      { type: "summarization_retry_finished" },
      { type: "bash_execution_update", delta: "d" },
    ]) {
      expect(reduce(base, pi(value))).toBe(base);
    }
  });

  // spec: TST-010, DMN-042
  test("pi events of a known type that do not decode become unknown notices", () => {
    for (const value of [
      { type: "message_end", message: { role: "nobody" } },
      { type: "tool_execution_start", toolName: "bash" },
      { type: "queue_update", steering: "s", followUp: [] },
      { type: "compaction_start", reason: "bored" },
      { type: "agent_settled_soon" },
      "not an object",
      42,
    ]) {
      const state = replay([pi(value)]);
      expect(state.notices).toEqual([{ position: 0, frame: { type: "unknown", data: value } }]);
    }
  });

  // spec: ARC-006
  test("invalid thread events leave the state unchanged", () => {
    const base = deepFreeze(emptyThreadState());
    for (const value of [
      null,
      "pi",
      { kind: "teleport" },
      { kind: "pi" },
      { kind: "omp", frame: { type: "agent_start" } },
      { kind: "history", session: { session_id: "s" }, messages: [] },
      { kind: "history", session: { session_id: "s", resumed: false }, messages: [{ role: "nobody" }] },
      { kind: "process", state: { state: "failed" } },
      { kind: "interaction", request: { id: "x", method: "teleport" } },
      { kind: "interaction_resolved", id: "x", resolution: { by: "robot" } },
      { kind: "presentation", request: { id: "x", method: "setTitle" } },
      { kind: "commands", commands: [{ name: "x", source: "nowhere" }] },
      { kind: "extension_error", error: { error: "x" } },
      { kind: "command_output" },
      { kind: "unknown" },
    ]) {
      expect(reduce(base, event(value))).toBe(base);
    }
  });
});
