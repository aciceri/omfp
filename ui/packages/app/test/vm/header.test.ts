/** L1: the thread header's view-model (port of the Dioxus `vm/header.rs` tests). */

import { describe, expect, test } from "bun:test";
import { emptyThreadState, replay, type ThreadEvent, type ThreadState, type TranscriptEntry } from "@omfp/core";
import {
  compactionsEnded,
  costLabel,
  decodeModels,
  decodeSession,
  decodeThinkingLevels,
  formatCost,
  handoffExcerpt,
  handoffThreadId,
  headerView,
  NO_DETAILS,
  savedModel,
  searchModels,
  splitModel,
  type ThreadDetails,
  threadCost,
  untrackedCost,
} from "../../src/vm/header.ts";
import { thread } from "../support/fixtures.ts";

const opus = {
  id: "opus",
  name: "Opus",
  api: "anthropic",
  provider: "anthropic",
  baseUrl: "",
  reasoning: true,
  input: ["text"],
  contextWindow: 200_000,
  maxTokens: 32000,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

function details(): ThreadDetails {
  return {
    session: decodeSession({
      sessionId: "s",
      model: opus,
      thinkingLevel: "high",
      contextUsage: { tokens: 84000, contextWindow: 200_000, percent: 42.0 },
    }),
    models: decodeModels({ models: [{ ...opus, id: "haiku", name: "Haiku" }, { broken: true }] }),
    modelsLoaded: true,
    thinkingLevels: decodeThinkingLevels({ levels: ["off", "low", 3] }),
    saved: undefined,
  };
}

/** `state` with `entries` after its transcript. */
const followed = (state: ThreadState, ...entries: TranscriptEntry[]): ThreadState => ({
  ...state,
  transcript: [...state.transcript, ...entries],
});

const withCosts = (...costs: number[]): ThreadState =>
  followed(
    emptyThreadState(),
    { message_id: null, message: { role: "user", content: "hi" } },
    ...costs.map((total) => ({
      message_id: null,
      message: { role: "assistant" as const, content: [], usage: { cost: { total } } },
    })),
  );

describe("header", () => {
  // spec: UI-030, UI-011
  test("the header shows model, thinking and context", () => {
    const view = headerView(thread("t", "checkout", "w1"), details());
    expect(view.model).toBe("anthropic/opus");
    expect(view.models).toEqual([
      { value: "anthropic/opus", label: "Opus (anthropic)", name: "Opus" },
      { value: "anthropic/haiku", label: "Haiku (anthropic)", name: "Haiku" },
    ]);
    expect(view.thinking).toBe("high");
    expect(view.thinkingLevels).toEqual(["high", "off", "low"]);
    expect(view.context).toBe("42% of 200k");
    expect(Object.keys(view)).not.toContain("workspace");
    expect(view.action).toBe("stop");
  });

  // spec: UI-030
  test("an unnamed thread shows the placeholder title; process state decides stop or restart", () => {
    const unnamed = headerView(thread("t", "", "w"), NO_DETAILS);
    expect([unnamed.title, unnamed.placeholder]).toEqual(["New thread", true]);
    const failed = headerView(thread("t", "x", "w", { process: { state: "failed", message: "boom" } }), NO_DETAILS);
    expect([failed.status, failed.failure, failed.action, failed.placeholder]).toEqual([
      "failed",
      "boom",
      "restart",
      false,
    ]);
  });

  // spec: UI-026
  test("an archived thread's header offers unarchive", () => {
    expect(headerView(thread("t", "x", "w", { archivedAt: 4 }), NO_DETAILS).archived).toBe(true);
    expect(headerView(thread("t", "x", "w"), NO_DETAILS).archived).toBe(false);
  });

  // spec: UI-388
  test("a start that failed for want of a login, or no model at all, offers Log in", () => {
    const failed = (message: string, stderr_tail?: string) =>
      headerView(
        thread("t", "x", "w", {
          process: { state: "failed", message, ...(stderr_tail === undefined ? {} : { stderr_tail }) },
        }),
        NO_DETAILS,
      ).login;
    const noDefault =
      "No default model selected. Use /login, set an API key environment variable, or select a local model with /model or --model.";
    expect([
      failed("omp failed to start: server closed", noDefault),
      failed(noDefault),
      failed("omp failed to start: server closed", "error: unknown option --foo"),
      failed("boom"),
    ]).toEqual([true, true, false, false]);
    expect(headerView(thread("t", "x", "w"), NO_DETAILS).login).toBe(false);

    const noModels = { ...NO_DETAILS, modelsLoaded: true };
    expect(headerView(thread("t", "x", "w"), noModels).noModels).toBe(true);
    // Not before `thread.models` answered, nor while omp lists models.
    expect(headerView(thread("t", "x", "w"), NO_DETAILS).noModels).toBe(false);
    expect(headerView(thread("t", "x", "w"), details()).noModels).toBe(false);
  });

  // spec: UI-751
  test("a failed start whose saved model is not usable shows it unavailable, the usable models and Log in", () => {
    const failed = thread("t", "x", "w", {
      process: { state: "failed", message: "omp failed to start: server closed" },
    });
    const saved = { ...details(), session: undefined, saved: "anthropic/claude-opus-5-5" };
    const view = headerView(failed, saved);
    expect([view.unavailable, view.model, view.login, view.noModels]).toEqual([
      "anthropic/claude-opus-5-5",
      "anthropic/claude-opus-5-5",
      true,
      false,
    ]);
    expect(view.models).toEqual([
      { value: "anthropic/claude-opus-5-5", label: "anthropic/claude-opus-5-5 (unavailable)", unavailable: true },
      { value: "anthropic/haiku", label: "Haiku (anthropic)", name: "Haiku" },
    ]);
    // No usable model at all: `No models` and Log in.
    expect(headerView(failed, { ...saved, models: [] }).noModels).toBe(true);

    // A usable saved model, a running thread, or models not read yet: nothing is unavailable.
    const usable = { ...saved, saved: "anthropic/haiku" };
    expect(headerView(failed, usable).unavailable).toBeUndefined();
    expect(headerView(thread("t", "x", "w"), saved).unavailable).toBeUndefined();
    expect(headerView(failed, { ...saved, modelsLoaded: false }).unavailable).toBeUndefined();

    expect(savedModel({ model: "fake/scripted" })).toBe("fake/scripted");
    expect(savedModel({ model: null })).toBeUndefined();
  });

  // spec: UI-1605
  test("search filters the unavailable saved model and does not rank it above a better match", () => {
    const failed = thread("t", "x", "w", { process: { state: "failed", message: "no key" } });
    const saved = { ...details(), session: undefined, saved: "anthropic/haiku-old" };
    const { models } = headerView(failed, saved);
    const values = (query: string) => searchModels(models, query).map(({ value }) => value);
    expect(values("")).toEqual(["anthropic/haiku-old", "anthropic/haiku"]);
    expect(values("haiku")).toEqual(["anthropic/haiku", "anthropic/haiku-old"]);
    expect(values("old")).toEqual(["anthropic/haiku-old"]);
    expect(values("sonnet")).toEqual([]);
  });

  // spec: UI-030, UI-691
  test("the session's own cost sums the assistant usage of the transcript", () => {
    expect(threadCost(withCosts())).toEqual({ session: 0, subagents: 0 });
    expect(formatCost(threadCost(withCosts(0.0125, 0.0125)).session)).toBe("$0.0250");
    expect(formatCost(12.5)).toBe("$12.50");
    // Only subagents' results carry their spend.
    const bash = followed(withCosts(0.5), {
      message_id: null,
      message: { role: "toolResult", toolName: "bash", details: { usage: { cost: { total: 3 } } } },
    });
    expect(threadCost(bash)).toEqual({ session: 0.5, subagents: 0 });
  });

  // spec: UI-692
  test("subagents cost what the results their thread read report: messages and task_wait results", () => {
    const state = followed(
      withCosts(0.125),
      {
        message_id: null,
        message: {
          role: "custom",
          customType: "subagent_result",
          content: "",
          details: { usage: { cost: { total: 1 } } },
        },
      },
      {
        message_id: null,
        message: {
          role: "toolResult",
          toolName: "task_wait",
          details: { results: [{ usage: { cost: { total: 0.25 } } }, { usage: { cost: { total: 0.5 } } }] },
        },
      },
      {
        message_id: null,
        message: { role: "toolResult", toolName: "task", details: { usage: { cost: { total: 9 } } } },
      },
    );
    expect(threadCost(state)).toEqual({ session: 0.125, subagents: 1.75 });
  });

  // spec: UI-691
  test("the session's own cost adds what omp spent outside the transcript, never below zero", () => {
    const state = withCosts(0.125, 0.25);
    expect(untrackedCost(2, state)).toBe(1.625);
    expect(untrackedCost(0.1, state)).toBe(0);
    expect(threadCost(state, untrackedCost(2, state))).toEqual({ session: 2, subagents: 0 });
  });

  // spec: UI-690
  test("the cost label: the session's own cost, then the subagents' in parentheses, both in its description", () => {
    expect(costLabel({ session: 0.5, subagents: 0 })).toEqual({
      text: "$0.5000",
      description: "Cost: session $0.5000",
    });
    expect(costLabel({ session: 0.38, subagents: 1.27 })).toEqual({
      text: "$0.3800 (+$1.27)",
      description: "Cost: session $0.3800, subagents $1.27",
    });
    expect(costLabel({ session: 0, subagents: 1.27 })?.text).toBe("$0.0000 (+$1.27)");
    expect([costLabel({ session: 0, subagents: 0 }), costLabel(undefined)]).toEqual([undefined, undefined]);
  });

  // spec: UI-030
  test("model values are parsed from the selector", () => {
    expect(splitModel("openrouter/anthropic/opus")).toEqual({ provider: "openrouter", modelId: "anthropic/opus" });
    expect(splitModel("opus")).toBeUndefined();
    expect(splitModel("/opus")).toBeUndefined();
  });

  // spec: UI-030
  test("malformed call results decode to nothing", () => {
    expect(decodeModels(null)).toEqual([]);
    expect(decodeThinkingLevels({ levels: "high" })).toEqual([]);
    expect(decodeSession("x")).toEqual({ model: undefined, thinkingLevel: undefined, contextUsage: undefined });
  });

  // spec: UI-030
  test("the compactions that ended, automatic or manual and whatever their outcome, count; their starts do not", () => {
    const events: ThreadEvent[] = [
      { kind: "pi", event: { type: "compaction_start", reason: "manual" } },
      {
        kind: "pi",
        event: { type: "compaction_end", reason: "manual", aborted: false, willRetry: false, errorMessage: "x" },
      },
      { kind: "pi", event: { type: "compaction_start", reason: "threshold" } },
      { kind: "pi", event: { type: "compaction_end", reason: "threshold", aborted: false, willRetry: false } },
    ];
    expect(compactionsEnded(emptyThreadState().notices)).toBe(0);
    const { notices } = replay(events);
    expect(compactionsEnded(notices)).toBe(2);
    expect(compactionsEnded(notices)).toBe(2);
  });
});

// spec: UI-1739
test("only the chosen identity, access, workspace and link can select a handoff result", () => {
  const request = {
    sourceThreadId: "source",
    workspaceId: "desk",
    offer: "a".repeat(64),
    access: "full",
    prompt: "check",
  } as const;
  const harness = {
    kind: "claude",
    account: "office",
    node: "laptop",
    access: "full",
    tools: "native",
    id: "Work",
    checksLogin: true,
  } as const;
  const reply = {
    id: "fresh",
    workspaceId: "desk",
    provenance: { createdBy: { kind: "user", handoffFrom: "source" } },
  };
  expect(handoffThreadId({ ...reply, harness }, request, harness)).toBe("fresh");
  for (const change of [
    { harness: { ...harness, account: "other" } },
    { id: "source" },
    { workspaceId: "elsewhere" },
    { parentThreadId: "other" },
    { swarmId: "" },
    { forkedFrom: {} },
    { provenance: { createdBy: { kind: "user" } } },
  ])
    expect(handoffThreadId({ ...reply, harness, ...change }, request, harness)).toBeUndefined();
  const supervised = { ...request, offer: "pi", access: "supervised" } as const;
  expect(handoffThreadId(reply, supervised, undefined)).toBeUndefined();
  expect(handoffThreadId({ ...reply, approvalMode: "always-ask" }, supervised, undefined)).toBe("fresh");
});

// spec: UI-1754, UI-1761
test("handoff text is an editable snapshot of the last exchange or of recent conversation", () => {
  const transcript: ThreadState["transcript"] = [
    { message_id: null, message: { role: "user", content: "Earlier" } },
    { message_id: null, message: { role: "assistant", content: [{ type: "text", text: "Before" }] } },
    { message_id: null, message: { role: "developer", content: "omit" } },
    {
      message_id: null,
      message: {
        role: "user",
        content: [
          { type: "text", text: "New" },
          { type: "image", mimeType: "image/png", data: "omit" },
        ],
      },
    },
    {
      message_id: null,
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "omit", narration: true },
          { type: "toolCall", name: "omit", arguments: { private: "omit" } },
        ],
      },
    },
    { message_id: null, message: { role: "toolResult", content: [{ type: "text", text: "omit" }] } },
    {
      message_id: null,
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "Now" },
          { type: "text", text: "ready" },
        ],
      },
    },
    {
      message_id: null,
      message: {
        role: "assistant",
        stopReason: "error",
        errorMessage: "omit",
        content: [{ type: "text", text: "omit" }],
      },
    },
  ];
  expect(handoffExcerpt(transcript, "reply")).toEqual({ text: "Assistant\nNow\nready", shortened: false });
  expect(
    handoffExcerpt(
      [...transcript, { message_id: null, message: { role: "user", content: "Another question" } }],
      "reply",
    ).text,
  ).toBe("");
  const last = handoffExcerpt(transcript, "last");
  expect(last).toEqual({ text: "You\nNew\n\nAssistant\nNow\nready", shortened: false });
  expect(handoffExcerpt(transcript, "recent").text).toBe(`You\nEarlier\n\nAssistant\nBefore\n\n${last.text}`);
  expect(handoffExcerpt([], "recent").text).toBe("");
  expect(Object.isFrozen(last)).toBe(true);
});

// spec: UI-1754
test("keep the newest text at the handoff limit and never split a character or cross an image-only user boundary", () => {
  const first = { message_id: null, message: { role: "user" as const, content: "earlier" } };
  const onlyImage = {
    message_id: null,
    message: { role: "user" as const, content: [{ type: "image" as const, data: "private", mimeType: "image/png" }] },
  };
  expect(handoffExcerpt([first, onlyImage], "last").text).toBe("");
  const message = {
    role: "assistant" as const,
    content: [{ type: "text" as const, text: `${"🚈".repeat(32000)}End` }],
  };
  const long = handoffExcerpt([first, { message_id: null, message }], "recent");
  expect(long.shortened).toBe(true);
  expect(long.text.length).toBeLessThanOrEqual(60_000);
  expect(long.text.endsWith("End")).toBe(true);
  expect(long.text.startsWith("Assistant\n🚈")).toBe(true);
  expect(long.text).not.toContain("earlier");
  const many = Array.from({ length: 40 }, (_, i) => ({
    message_id: null,
    message: { role: "user" as const, content: `line ${i}!` },
  }));
  expect(handoffExcerpt(many, "recent").text).not.toContain("line 0!");
  expect(handoffExcerpt(many, "recent").shortened).toBe(true);
});
