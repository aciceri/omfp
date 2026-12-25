/** L4: `omfp:header` over a fake client. */

import { afterEach, describe, expect, test } from "bun:test";
import type { CallMethod } from "@omfp/client";
import type { ThreadEvent } from "@omfp/core";
import type { ThreadSummary } from "@omfp/protocol";
import { act, cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import {
  AUTH_REVISION,
  DRAFT_THREAD,
  draftKey,
  ERRORS,
  FRAME_LAYOUT,
  LOGIN,
  OmfpProvider,
  RENAMING_THREAD,
  REVEAL_WIDGET,
  SELECTED_THREAD,
  SUCCESSES,
} from "../../src/sdk/index.ts";
import { Composer } from "../../src/widgets/chat/composer.tsx";
import { ClockContext } from "../../src/widgets/chat/state.ts";
import { DraftModeControls, ThreadMoreButton, ThreadRename } from "../../src/widgets/header/header.tsx";
import { HeaderWidget } from "../../src/widgets/header/index.ts";
import { captureDownloads } from "../support/downloads.ts";
import { folder, thread, workspace } from "../support/fixtures.ts";
import { type FakeClient, renderWithHost, testHost } from "../support/host.tsx";
import { installResizeObserver, resize } from "../support/resize.ts";
import { fixtureEvents, isEvent } from "./chat/fixtures.ts";
import { ManualClock } from "./chat/harness.tsx";

afterEach(cleanup);

const opus = { id: "opus", name: "Opus", provider: "anthropic" };

function answer(client: FakeClient): void {
  const answers: Partial<Record<CallMethod, unknown>> = {
    "thread.state": {
      sessionId: "s",
      model: opus,
      thinkingLevel: "high",
      contextUsage: { tokens: 1, contextWindow: 200_000, percent: 42 },
    },
    "thread.models": { models: [opus, { id: "haiku", name: "Haiku", provider: "anthropic" }] },
    "thread.thinking_levels": { levels: ["off", "high"] },
    "threads.update": {},
    "threads.archive": {},
    "threads.unarchive": {},
    "threads.delete": {},
    "thread.stop": {},
    "thread.restart": {},
    "thread.set_model": {},
    "thread.set_thinking": {},
  };
  for (const [method, result] of Object.entries(answers)) {
    client.answers.set(method as CallMethod, () => result);
  }
}

function setup(summary: ThreadSummary = thread("t1", "checkout", "w1"), clock?: ManualClock, models?: unknown[]) {
  const base = testHost();
  answer(base.client);
  if (models !== undefined) base.client.answers.set("thread.models", () => ({ models }));
  base.host.window.set(SELECTED_THREAD, summary.id);
  const ui = <HeaderWidget />;
  const test = renderWithHost(clock === undefined ? ui : <ClockContext value={clock}>{ui}</ClockContext>, base);
  test.client.connected();
  test.client.index({ workspaces: [workspace("w1", [folder("w1", "fe")])], threads: [summary] });
  test.flush();
  return { ...test, user: userEvent.setup() };
}

async function choose(user: UserEvent, testid: string, option: string): Promise<void> {
  await user.click(within(screen.getByTestId(testid)).getByRole("button"));
  await user.click(await screen.findByRole("option", { name: option }));
}

/** Opens the header's `⋯` popover (UI-482) and returns it. */
async function openMore(user: UserEvent): Promise<HTMLElement> {
  await user.click(screen.getByTestId("header-more"));
  return screen.findByTestId("header-more-dialog");
}

/** Presses `testid` in the header's `⋯` popover (UI-482). */
async function fromMore(user: UserEvent, testid: string): Promise<void> {
  await user.click(within(await openMore(user)).getByTestId(testid));
}

describe("omfp:header", () => {
  // spec: UI-274
  test("a badge counts what runs in the background and shows omfp:background", async () => {
    const test = setup();
    expect(screen.queryByTestId("background-badge")).toBeNull();
    const events = fixtureEvents("async_bash_tool_call");
    const ended = events.findIndex(isEvent("tool_execution_end")) + 1;
    test.client.thread("t1", events.slice(0, ended));
    test.flush();
    const badge = within(screen.getByTestId("thread-header")).getByTestId("background-badge");
    expect([badge.textContent, badge.getAttribute("aria-label")]).toEqual([
      "1",
      "1 background command runs: show them",
    ]);
    await test.user.click(badge);
    expect(test.host.window.get(REVEAL_WIDGET)?.reference).toBe("omfp:background");
    test.client.threadEvents("t1", ...events.slice(ended));
    test.flush();
    expect(screen.queryByTestId("background-badge")).toBeNull();
  });

  // spec: UI-1258
  test("one running job shows progress inline; multiple jobs keep the count with progress in the tooltip", async () => {
    const clock = new ManualClock(10_000);
    const job = {
      jobId: "bg_1",
      command: "build",
      exitCode: null,
      state: "running" as const,
      progress: { percent: 60, etaAt: 14_000, note: "Compiling" },
    };
    const summary = thread("t1", "build", "w1", { agentJobs: [job] });
    const test = setup(summary, clock);
    expect(screen.queryByTestId("background-badge")).toBeNull();
    const events = fixtureEvents("async_bash_tool_call");
    const running = events.slice(0, events.findIndex(isEvent("tool_execution_end")) + 1);
    test.client.thread("t1", running);
    test.flush();
    const badge = screen.getByTestId("background-badge");
    expect(screen.getByTestId("background-badge-progress").textContent).toBe("60% · ~4s");
    await focusBackgroundBadge(test.user);
    const tooltip = await screen.findByTestId("background-badge-tip");
    expect(tooltip.textContent).toContain("Compiling");
    act(() => clock.advance(2_000));
    expect(screen.getByTestId("background-badge-progress").textContent).toBe("60% · ~2s");
    test.client.indexEvents({
      kind: "thread_upserted",
      thread: {
        ...summary,
        agentJobs: [job, { ...job, jobId: "bg_2", command: "download", progress: { percent: 30 } }],
      },
    });
    test.flush();
    expect(badge.dataset.count).toBe("1");
    const second: ThreadEvent[] = JSON.parse(
      JSON.stringify(running.filter((event) => event.kind !== "history"))
        .replaceAll("call_bash_bg", "call_bash_bg2")
        .replaceAll('"bg_1"', '"bg_2"'),
    );
    test.client.threadEvents("t1", ...second);
    test.flush();
    expect(badge.textContent).toBe("2");
    expect(tooltip.textContent).toContain("build: 60% · ~2s");
    expect(tooltip.textContent).toContain("download: 30%");
    act(() => clock.advance(1_000));
    expect(tooltip.textContent).toContain("build: 60% · ~1s");
    await test.user.keyboard("{Enter}");
    expect(test.host.window.get(REVEAL_WIDGET)?.reference).toBe("omfp:background");
  });

  // spec: UI-690, UI-691, UI-692
  test("the cost: the session's own, then what its subagents' results report, in the ⋯", async () => {
    const test = setup();
    test.client.answers.set("thread.session", () => ({ usage: { cost: 0.125 } }));
    const user = { role: "user" as const, content: [{ type: "text", text: "go" }], timestamp: 0 };
    const reply = {
      role: "assistant" as const,
      content: [{ type: "text", text: "ok" }],
      usage: { cost: { total: 0.125 } },
    };
    const result = {
      role: "custom" as const,
      customType: "subagent_result",
      content: "Subagent `A` completed",
      display: true,
      details: { key: "A", usage: { cost: { total: 1.25 } } },
    };
    test.client.thread("t1", [
      { kind: "pi", event: { type: "message_end", message: user } } as ThreadEvent,
      { kind: "pi", event: { type: "message_end", message: reply } } as ThreadEvent,
    ]);
    test.flush();
    const more = await openMore(test.user);
    const cost = () => within(more).getByTestId("session-cost");
    const label = () => [cost().textContent, cost().getAttribute("aria-label"), cost().getAttribute("title")];
    expect(label()).toEqual(["$0.1250", "Cost: session $0.1250", "Cost: session $0.1250"]);
    test.client.threadEvents("t1", { kind: "pi", event: { type: "message_end", message: result } });
    test.flush();
    const done = "Cost: session $0.1250, subagents $1.25";
    await waitFor(() => expect(label()).toEqual(["$0.1250 (+$1.25)", done, done]));
  });

  // spec: UI-030
  test("without a selected thread the header says so", () => {
    renderWithHost(<HeaderWidget />);
    expect(screen.getByTestId("header-empty").textContent).toBe("No thread selected");
  });

  // spec: UI-030, UI-020
  test("it shows the title, process state and the session's model, thinking and context; no tags, no workspace", async () => {
    const { user } = setup();
    expect(screen.getByTestId("thread-title").textContent).toBe("checkout");
    expect(screen.queryByTestId("edit-tags")).toBeNull();
    expect(screen.queryAllByTestId("workspace-chip").length).toBe(0);
    expect(screen.getByTestId("thread-state").dataset.status).toBe("idle");
    await openMore(user);
    await waitFor(() => expect(screen.getByTestId("context-usage").textContent).toBe("84k/200k"));
    expect(screen.getByTestId("context-usage").getAttribute("aria-label")).toBe("Context window usage: 42% of 200k");
    expect(within(screen.getByTestId("model-select")).getByRole("button").textContent).toContain("Opus (anthropic)");
    expect(within(screen.getByTestId("thinking-select")).getByRole("button").textContent).toContain("high");
  });

  // spec: UI-030
  test("the model is a brain button whose tooltip names it; its list ends with a login to another provider", async () => {
    const { client, host, user } = setup();
    const model = screen.getByTestId("model-select");
    const button = within(model).getByRole("button");
    // Only the brain shows: the value stays the button's accessible text, visually hidden, with no chevron.
    await waitFor(() => expect(button.textContent).toContain("Opus (anthropic)"));
    const value = button.querySelector(".omfp-select__value");
    expect([
      model.dataset.iconOnly,
      button.querySelector('[data-icon="brain"]') !== null,
      value?.classList.contains("omfp-visually-hidden"),
      button.querySelector(".omfp-select__chevron"),
    ]).toEqual(["true", true, true, null]);
    await user.click(button);
    const options = await screen.findAllByRole("option");
    expect(options.map((option) => option.textContent)).toEqual([
      "Opus (anthropic)",
      "Haiku (anthropic)",
      "Log in to a Pi provider…",
    ]);
    await user.click(screen.getByRole("option", { name: "Log in to a Pi provider…" }));
    expect(host.window.get(LOGIN)).toEqual({ providerId: undefined });
    expect(client.callsTo("thread.set_model")).toEqual([]);
  });

  // spec: UI-1605
  test("the picker renders and searches Pi's labels, using rank only to break equally good matches", async () => {
    const { client, user } = setup(undefined, undefined, [
      opus,
      { id: "org/copy", name: "Small", provider: "local", label: "hf cache", rank: 2 },
      { id: "org/preset", name: "Small", provider: "local", label: "preset", rank: 0 },
      { id: "default-rank", name: "Small", provider: "local" },
      { id: "plain", name: "Small Other", provider: "local" },
      { id: "unranked", name: "Small Lite", provider: "local" },
      { id: "alternate", name: "Not So Small", provider: "local", rank: -1 },
    ]);
    const button = within(screen.getByTestId("model-select")).getByRole("button");
    const keys = () => screen.getAllByRole("option").map((option) => option.dataset.key);
    await waitFor(() => expect(button.textContent).toContain("Opus (anthropic)"));
    await user.click(button);
    const search = await screen.findByRole("searchbox", { name: "Search models" });
    expect(keys()).toEqual([
      "anthropic/opus",
      "local/org/copy",
      "local/org/preset",
      "local/default-rank",
      "local/plain",
      "local/unranked",
      "local/alternate",
      "omfp:login",
    ]);
    await user.type(search, "small");
    expect(keys()).toEqual([
      "local/org/preset",
      "local/default-rank",
      "local/org/copy",
      "local/plain",
      "local/unranked",
      "local/alternate",
      "omfp:login",
    ]);
    await user.clear(search);
    await user.type(search, "HF CACHE");
    expect(keys()).toEqual(["local/org/copy", "omfp:login"]);
    const cached = screen.getByRole("option", { name: /hf cache/i });
    expect(cached.textContent).toContain("hf cache");
    await user.clear(search);
    await user.type(search, "local/org/copy");
    expect(keys()).toEqual(["local/org/copy", "omfp:login"]);
    await user.keyboard("{Enter}");
    expect(client.callsTo("thread.set_model").map((call) => call.params)).toEqual([
      { threadId: "t1", provider: "local", modelId: "org/copy" },
    ]);
    await user.click(button);
    expect((await screen.findByRole<HTMLInputElement>("searchbox", { name: "Search models" })).value).toBe("");
  });

  // spec: UI-202
  test("the full header's title carries the full title as its tooltip, as the compact one does", () => {
    const long = "a thread title long enough to be cut with an ellipsis in the full header";
    setup(thread("t1", long, "w1"));
    expect(screen.getByTestId("thread-title").getAttribute("title")).toBe(long);
  });

  // spec: UI-030, UI-023, UI-092, UI-286
  test("rename in place: Enter saves through threads.update, Escape cancels, both back on the title; unnamed threads start empty", async () => {
    const { client, user } = setup(thread("t1", "", "w1"));
    const title = screen.getByTestId("thread-title");
    expect([title.textContent, title.dataset.placeholder]).toEqual(["New thread", "true"]);
    await fromMore(user, "rename-thread");
    const input = screen.getByTestId("title-input");
    expect(document.activeElement === input).toBe(true);
    expect((input as HTMLInputElement).value).toBe("");
    await user.type(input, "checkout v2{Enter}");
    expect(client.callsTo("threads.update").map((call) => call.params)).toEqual([
      { threadId: "t1", title: "checkout v2" },
    ]);
    // The focus stays on the renamed item: its title.
    expect(document.activeElement?.getAttribute("data-testid")).toBe("thread-title");
    await fromMore(user, "rename-thread");
    await user.type(screen.getByTestId("title-input"), "x{Escape}");
    expect(screen.queryByTestId("title-input")).toBeNull();
    expect(document.activeElement?.getAttribute("data-testid")).toBe("thread-title");
    expect(client.callsTo("threads.update")).toHaveLength(1);
  });

  // spec: UI-030
  test("choosing a model or thinking level sets it and refreshes the session", async () => {
    const { client, user } = setup();
    const model = within(screen.getByTestId("model-select")).getByRole("button");
    await waitFor(() => expect(model.textContent).toContain("Opus (anthropic)"));
    await choose(user, "model-select", "Haiku (anthropic)");
    expect(client.callsTo("thread.set_model").map((call) => call.params)).toEqual([
      { threadId: "t1", provider: "anthropic", modelId: "haiku" },
    ]);
    await openMore(user);
    await choose(user, "thinking-select", "off");
    expect(client.callsTo("thread.set_thinking").map((call) => call.params)).toEqual([
      { threadId: "t1", level: "off" },
    ]);
    await waitFor(() => expect(client.callsTo("thread.state")).toHaveLength(3));
  });

  // spec: UI-030
  test("the context usage is read again when a turn settles and when a compaction ends, not only on selection", async () => {
    const test = setup();
    await openMore(test.user);
    const usage = () => screen.getByTestId("context-usage").textContent;
    await waitFor(() => expect(usage()).toBe("84k/200k"));
    const contextAt = (percent: number) =>
      test.client.answers.set("thread.state", () => ({
        sessionId: "s",
        model: opus,
        thinkingLevel: "high",
        contextUsage: { tokens: 1, contextWindow: 200_000, percent },
      }));
    const settled = (value: boolean) => {
      test.client.index({
        workspaces: [workspace("w1", [folder("w1", "fe")])],
        threads: [thread("t1", "checkout", "w1", { settled: value })],
      });
      test.flush();
    };
    test.client.thread("t1", []);
    test.flush();
    settled(false);
    contextAt(60);
    settled(true);
    await waitFor(() => expect(usage()).toBe("120k/200k"));
    contextAt(10);
    test.client.threadEvents(
      "t1",
      { kind: "pi", event: { type: "compaction_start", reason: "manual" } },
      { kind: "pi", event: { type: "compaction_end", reason: "manual", aborted: false, willRetry: false } },
    );
    test.flush();
    await waitFor(() => expect(usage()).toBe("20k/200k"));
    contextAt(30);
    test.client.threadEvents("t1", {
      kind: "pi",
      event: { type: "compaction_end", reason: "threshold", aborted: false, willRetry: false },
    });
    test.flush();
    await waitFor(() => expect(usage()).toBe("60k/200k"));
  });

  // spec: UI-1255
  test("the context meter marks the live compaction threshold and removes it when unavailable", async () => {
    const test = setup();
    await openMore(test.user);
    const meter = () => screen.getByTestId("context-usage");
    const marker = () => meter().querySelector<HTMLElement>(".omfp-gauge__marker");
    const contextAt = (compactionThresholdTokens?: number) =>
      test.client.answers.set("thread.state", () => ({
        model: opus,
        thinkingLevel: "high",
        contextUsage: { tokens: 84_000, contextWindow: 200_000, percent: 42, compactionThresholdTokens },
      }));

    contextAt(180_000);
    await choose(test.user, "thinking-select", "off");
    await waitFor(() => expect(marker()?.style.insetInlineStart).toBe("90%"));
    const label = "42% of 200k; Auto-compaction threshold: 180,000 tokens";
    expect(meter().parentElement?.title).toBe(label);
    expect(meter().getAttribute("aria-label")).toBe(`Context window usage: ${label}`);

    contextAt();
    test.client.thread("t1", []);
    test.client.threadEvents("t1", {
      kind: "pi",
      event: { type: "compaction_end", reason: "manual", aborted: false, willRetry: false },
    });
    test.flush();
    await waitFor(() => expect(marker() === null).toBe(true));
    expect(meter().parentElement?.title).toBe("42% of 200k");
  });

  // spec: UI-030, UI-1967, UI-1968, UI-1972
  test("sending waits for the selected model to be applied without losing the first message", async () => {
    const base = testHost();
    answer(base.client);
    base.client.answers.delete("thread.set_model");
    base.host.window.set(SELECTED_THREAD, "t1");
    const { client, flush } = renderWithHost(
      <>
        <HeaderWidget />
        <Composer threadId="t1" busy={false} abortable={false} commands={[]} />
      </>,
      base,
    );
    client.connected();
    client.index({ workspaces: [workspace("w1")], threads: [thread("t1", "", "w1")] });
    flush();
    const user = userEvent.setup();
    await user.type(screen.getByTestId("composer-input"), "first message");
    expect(screen.getByTestId("send").hasAttribute("disabled")).toBe(false);
    await choose(user, "model-select", "Haiku (anthropic)");
    expect(screen.getByTestId("send-status").textContent).toBe("Switching model…");
    expect(screen.getByTestId("send").hasAttribute("disabled")).toBe(true);
    expect(document.activeElement === screen.getByTestId("composer-input")).toBe(true);
    await user.keyboard("{Enter}");
    expect(client.callsTo("thread.prompt")).toHaveLength(0);
    expect(screen.getByTestId("composer-input")).toHaveProperty("value", "first message");
    act(() => screen.getByTestId("composer-input").blur());
    await act(async () => client.callsTo("thread.set_model")[0]?.reject(new Error("Model unavailable")));
    expect(base.host.window.get(ERRORS).map(({ text }) => text)).toEqual(["Model unavailable"]);
    expect(document.activeElement === screen.getByTestId("composer-input")).toBe(false);
    expect(screen.getByTestId("send-status").textContent).toBe("");
    expect(screen.getByTestId("send").hasAttribute("disabled")).toBe(false);
    expect(screen.getByTestId("composer-input")).toHaveProperty("value", "first message");
    await choose(user, "model-select", "Haiku (anthropic)");
    expect(screen.getByTestId("send-status").textContent).toBe("Switching model…");
    expect(document.activeElement === screen.getByTestId("composer-input")).toBe(true);
    act(() => screen.getByTestId("composer-input").blur());
    act(() => client.callsTo("thread.set_model")[1]?.resolve({}));
    await waitFor(() => expect(screen.getByTestId("send").hasAttribute("disabled")).toBe(false));
    expect(document.activeElement === screen.getByTestId("composer-input")).toBe(false);
    expect(screen.getByTestId("send-status").textContent).toBe("");
    expect(client.callsTo("thread.prompt")).toHaveLength(0);
    await user.click(screen.getByTestId("send"));
    expect(screen.getByTestId("send-status").textContent).toBe("Sending…");
    expect(client.callsTo("thread.prompt").map((call) => call.params)).toEqual([
      { threadId: "t1", text: "first message" },
    ]);
  });

  // spec: UI-030, UI-482, UI-524
  test("stop for a running process, restart with the failure for a failed one", async () => {
    const { client, user } = setup();
    await fromMore(user, "process-action");
    expect(screen.queryAllByTestId("header-more-dialog").length).toBe(0);
    expect(client.callsTo("thread.stop")).toHaveLength(1);
    cleanup();
    const failed = setup(thread("t1", "x", "w1", { process: { state: "failed", message: "omp exited" } }));
    // Why it failed: the state's tooltip and description, and the ⋯ popover's first line; not a text of the row.
    const state = screen.getByTestId("thread-state");
    expect([state.getAttribute("title"), state.getAttribute("aria-description")]).toEqual(["omp exited", "omp exited"]);
    expect(screen.queryAllByTestId("thread-failure").length).toBe(0);
    const more = await openMore(failed.user);
    expect(within(more).getByTestId("thread-failure").textContent).toBe("omp exited");
    await failed.user.click(within(more).getByTestId("process-action"));
    expect(failed.client.callsTo("thread.restart")).toHaveLength(1);
  });

  // spec: UI-026, UI-482
  test.each(["delete-thread", "archive-thread"])("%s clears the selection and draft immediately", async (control) => {
    const { client, host, user } = setup();
    host.window.set(draftKey("t1"), { text: "half", images: [], pastes: [] });
    await fromMore(user, control);
    const method = control === "delete-thread" ? "threads.delete" : "threads.archive";
    expect(client.callsTo(method).map((call) => call.params)).toEqual([{ threadId: "t1" }]);
    expect(client.callsTo(control === "delete-thread" ? "threads.archive" : "threads.delete")).toHaveLength(0);
    expect(host.window.get(SELECTED_THREAD)).toBeUndefined();
    expect(host.window.get(draftKey("t1")).text).toBe("");
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  // spec: UI-026, UI-482
  test("an archived thread offers unarchive", async () => {
    const { client, user } = setup(thread("t1", "x", "w1", { archivedAt: 2 }));
    await user.click(screen.getByTestId("header-more"));
    const archive = within(await screen.findByTestId("header-more-dialog")).getByTestId("archive-thread");
    expect(archive.textContent).toBe("Unarchive");
    await user.click(archive);
    expect(client.callsTo("threads.unarchive")).toHaveLength(1);
  });

  // spec: UI-1241, UI-1242, UI-1985
  test("a thread with a tool list shows a small tools chip inside ⋯ whose kit tooltip lists them; every tool: none", async () => {
    const test = setup(thread("t1", "checkout", "w1", { tools: ["read", "bash"] }));
    expect(screen.queryAllByTestId("thread-tools").length).toBe(0);
    await openMore(test.user);
    const chip = screen.getByTestId("thread-tools");
    expect(chip.textContent).toBe("2 tools");
    expect(chip.getAttribute("aria-label")).toBe("Only these tools: read, bash");
    expect(chip.getAttribute("tabindex")).toBe("0");
    for (let step = 0; step < 30 && document.activeElement?.getAttribute("data-testid") !== "thread-tools"; step++) {
      await test.user.tab();
    }
    expect(document.activeElement?.getAttribute("data-testid")).toBe("thread-tools");
    expect((await screen.findByTestId("thread-tools-tip")).textContent).toBe("Only these tools: read, bash");
    act(() => {
      test.client.indexEvents({ kind: "thread_upserted", thread: thread("t1", "checkout", "w1", { tools: [] }) });
      test.flush();
    });
    expect(screen.getByTestId("thread-tools").textContent).toBe("no tools");
    expect(screen.getByTestId("thread-tools").getAttribute("aria-label")).toBe(
      "No tools: this thread's agent can use no tool",
    );
    act(() => {
      test.client.indexEvents({ kind: "thread_upserted", thread: thread("t1", "checkout", "w1") });
      test.flush();
    });
    expect(screen.queryAllByTestId("thread-tools").length).toBe(0);
  });

  // spec: UI-1052, UI-1985
  test("an approval mode other than yolo shows as a chip inside ⋯, following the summary", async () => {
    const test = setup(thread("t1", "checkout", "w1", { approvalMode: "always-ask" }));
    expect(screen.queryByTestId("approval-mode")).toBeNull();
    await openMore(test.user);
    const chip = screen.getByTestId("approval-mode");
    expect(chip.textContent).toBe("asks: always-ask");
    expect(chip.getAttribute("title")).toContain("Approval mode always-ask");
    act(() => {
      test.client.indexEvents({
        kind: "thread_upserted",
        thread: thread("t1", "checkout", "w1", { approvalMode: "yolo" }),
      });
      test.flush();
    });
    expect(screen.queryByTestId("approval-mode")).toBeNull();
  });

  // spec: UI-482, UI-030
  test("the title row: the title, the state, the model and ⋯; everything else only in the ⋯", async () => {
    const { user } = setup();
    const header = screen.getByTestId("thread-header");
    const ids = [...header.querySelectorAll("[data-testid]")].map((e) => e.getAttribute("data-testid"));
    // `hidden-select-container` is React Aria's hidden native select inside the model's.
    expect(ids).toEqual(["thread-title", "thread-state", "model-select", "hidden-select-container", "header-more"]);
    const more = await openMore(user);
    expect(
      ["rename-thread", "archive-thread", "delete-thread", "process-action", "thinking-select", "model-select"].map(
        (testid) => within(more).queryAllByTestId(testid).length,
      ),
    ).toEqual([1, 1, 1, 1, 1, 0]);
  });

  // spec: UI-483
  test("what is not a control has no box; the controls are bordered buttons, the one call to action primary", async () => {
    const { user } = setup(
      thread("t1", "x", "w1", {
        process: {
          state: "failed",
          message: "omp failed to start: server closed",
          stderr_tail: "No default model selected. Use /login, or pass --model.",
        },
      }),
    );
    expect(screen.getByTestId("thread-state").dataset.bare).toBe("true");
    expect(screen.getByTestId("header-more").dataset.variant).toBe("secondary");
    const more = await openMore(user);
    const variant = (testid: string) => within(more).getByTestId(testid).dataset.variant;
    expect(["process-action", "header-login"].map(variant)).toEqual(["secondary", "primary"]);
  });

  // spec: UI-202
  test("the header is one row at any width: title, state, model and a ⋯ popover with the rest", async () => {
    const restore = installResizeObserver();
    try {
      const { client, user } = setup();
      const header = screen.getByTestId("thread-header");
      const inHeader = (testid: string) => within(header).queryAllByTestId(testid).length;
      const row = ["thread-title", "thread-state", "model-select", "header-more", "process-action", "archive-thread"];
      for (const width of [600, 1000]) {
        resize(header, width);
        expect(header.dataset.compact).toBeUndefined();
        expect(row.map(inHeader)).toEqual([1, 1, 1, 1, 0, 0]);
        expect(["thinking-select", "rename-thread"].map(inHeader)).toEqual([0, 0]);
      }
      resize(header, 600);
      await fromMore(user, "rename-thread");
      expect(screen.queryAllByTestId("header-more-dialog").length).toBe(0);
      expect(within(header).queryAllByTestId("title-input").length).toBe(1);
      await user.keyboard("{Escape}");
      await fromMore(user, "archive-thread");
      expect(client.callsTo("threads.archive").map((call) => call.params)).toEqual([{ threadId: "t1" }]);
    } finally {
      restore();
    }
  });

  // spec: UI-388
  test("a start that failed for want of a login offers Log in beside Restart; another failure does not", async () => {
    const noDefault =
      "No default model selected. Use /login, set an API key environment variable, or select a local model with /model or --model.";
    const { host, user } = setup(
      thread("t1", "x", "w1", {
        process: { state: "failed", message: "omp failed to start: server closed", stderr_tail: noDefault },
      }),
    );
    const more = await openMore(user);
    expect(within(more).getByTestId("process-action").dataset.action).toBe("restart");
    const login = within(more).getByTestId("header-login");
    expect(login.textContent).toBe("Pi login");
    await user.click(login);
    expect(host.window.get(LOGIN)).toEqual({ providerId: undefined });
    cleanup();
    const other = setup(thread("t1", "x", "w1", { process: { state: "failed", message: "omp exited" } }));
    await openMore(other.user);
    expect(screen.queryAllByTestId("header-login").length).toBe(0);
  });

  // spec: UI-751
  test("a failed start's unusable saved model: the header says so, offers the usable models and Log in, and only a pick changes it", async () => {
    const base = testHost();
    answer(base.client);
    base.client.answers.set("auth.models", () => ({ models: [opus] }));
    base.client.answers.set("thread.session", () => ({ model: "anthropic/claude-opus-5-5" }));
    base.host.window.set(SELECTED_THREAD, "t1");
    const { client, host, flush } = renderWithHost(<HeaderWidget />, base);
    client.connected();
    const failed = thread("t1", "x", "w1", {
      process: {
        state: "failed",
        message: "omp failed to start: omp did not become ready: server closed",
        stderr_tail: "SessionModelRestoreError: Could not restore model anthropic/claude-opus-5-5",
      },
    });
    client.index({ workspaces: [workspace("w1")], threads: [failed] });
    flush();
    const user = userEvent.setup();

    const select = screen.getByTestId("model-select");
    await waitFor(() => expect(select.dataset.unavailable).toBe("true"));
    const more = await openMore(user);
    const note = within(more).getByTestId("model-unavailable");
    expect(note.textContent).toBe(
      "The saved model anthropic/claude-opus-5-5 is unavailable. Choose another model or log in to resume this conversation.",
    );
    expect(select.dataset.unavailable).toBe("true");
    expect(within(select).getByRole("button").textContent).toContain("anthropic/claude-opus-5-5 (unavailable)");
    // Read without starting omp; nothing is switched by itself.
    expect(client.callsTo("thread.state").length).toBe(0);
    expect(client.callsTo("thread.set_model").length).toBe(0);

    // Log in beside Restart opens the provider picker.
    expect(within(more).getByTestId("process-action").dataset.action).toBe("restart");
    await user.click(within(more).getByTestId("header-login"));
    expect(host.window.get(LOGIN)).toEqual({ providerId: undefined });

    // The saved model cannot be picked again; a usable one is stored and resumes the conversation.
    await user.click(within(select).getByRole("button"));
    const saved = await screen.findByRole("option", { name: "anthropic/claude-opus-5-5 (unavailable)" });
    expect(saved.getAttribute("aria-disabled")).toBe("true");
    await user.click(await screen.findByRole("option", { name: "Opus (anthropic)" }));
    expect(client.callsTo("thread.set_model").map((call) => call.params)).toEqual([
      { threadId: "t1", provider: "anthropic", modelId: "opus" },
    ]);
  });

  // spec: UI-385, UI-388
  test("with no model the model list offers Log in, and a login of the window reads the models again", async () => {
    setup();
    // The default answer lists models: the selector shows.
    await waitFor(() => expect(screen.queryAllByTestId("model-select").length).toBe(1));
    expect(screen.queryAllByTestId("models-login").length).toBe(0);
    cleanup();

    const base = testHost();
    answer(base.client);
    base.client.answers.set("thread.models", () => ({ models: [] }));
    base.client.answers.set("thread.state", () => ({ sessionId: "s" }));
    base.host.window.set(SELECTED_THREAD, "t1");
    const { client, host, flush } = renderWithHost(<HeaderWidget />, base);
    client.connected();
    client.index({ workspaces: [workspace("w1")], threads: [thread("t1", "checkout", "w1")] });
    flush();
    const login = await screen.findByTestId("models-login");
    expect(screen.getByTestId("no-models").textContent).toBe("No modelsPi login");
    await userEvent.setup().click(login);
    expect(host.window.get(LOGIN)).toEqual({ providerId: undefined });

    // A login worked: the models are read again and the list shows.
    expect(client.callsTo("thread.models").length).toBe(1);
    client.answers.set("thread.models", () => ({ models: [opus] }));
    act(() => host.window.set(AUTH_REVISION, (revision) => revision + 1));
    await waitFor(() => expect(client.callsTo("thread.models").length).toBe(2));
    await screen.findByTestId("model-select");
    expect(screen.queryAllByTestId("models-login").length).toBe(0);
  });

  // spec: UI-998, UI-030
  test("stopped threads shown one after the other read the usable models once, again after a login", async () => {
    const base = testHost();
    answer(base.client);
    base.client.answers.set("auth.models", () => ({ models: [opus] }));
    base.host.window.set(SELECTED_THREAD, "t1");
    const { client, host, flush } = renderWithHost(<HeaderWidget />, base);
    client.connected();
    const stopped = { process: { state: "stopped" } } as const;
    client.index({
      workspaces: [workspace("w1")],
      threads: [thread("t1", "one", "w1", stopped), thread("t2", "two", "w1", stopped)],
    });
    flush();
    await screen.findByTestId("model-select");
    act(() => host.window.set(SELECTED_THREAD, "t2"));
    await waitFor(() => expect(screen.getByTestId("thread-header").dataset.threadId).toBe("t2"));
    await screen.findByTestId("model-select");
    // Each `auth.models` starts a short-lived omp; nothing asked would start a thread's.
    expect(client.calls.map((call) => call.method)).toEqual(["auth.models"]);

    act(() => host.window.set(AUTH_REVISION, (revision) => revision + 1));
    await waitFor(() => expect(client.callsTo("auth.models").length).toBe(2));
  });
});

describe("`:model`, omp's `/model` in omfp", () => {
  // spec: UI-980
  test("thread.pickModel opens the header's model list; without a model it logs in", async () => {
    const { client, host, user } = setup();
    await waitFor(() =>
      expect(within(screen.getByTestId("model-select")).getByRole("button").textContent).toContain("Opus (anthropic)"),
    );
    expect(host.commands.resolve("model")?.id).toBe("thread.pickModel");
    act(() => {
      host.commands.run("thread.pickModel");
    });
    await user.click(await screen.findByRole("option", { name: "Haiku (anthropic)" }));
    expect(client.callsTo("thread.set_model").map((call) => call.params)).toEqual([
      { threadId: "t1", provider: "anthropic", modelId: "haiku" },
    ]);
    cleanup();

    const base = testHost();
    answer(base.client);
    base.client.answers.set("thread.models", () => ({ models: [] }));
    base.client.answers.set("thread.state", () => ({ sessionId: "s" }));
    base.host.window.set(SELECTED_THREAD, "t1");
    const empty = renderWithHost(<HeaderWidget />, base);
    empty.client.connected();
    empty.client.index({ workspaces: [workspace("w1")], threads: [thread("t1", "checkout", "w1")] });
    empty.flush();
    await screen.findByTestId("models-login");
    act(() => {
      empty.host.commands.run("model");
    });
    expect(empty.host.window.get(LOGIN)).toEqual({ providerId: undefined });
  });
});

describe("the header on a phone", () => {
  // spec: UI-419
  test("a thread's header gives way to the mode line; its ⋯ there holds the model, which :model opens", async () => {
    const base = testHost();
    answer(base.client);
    base.host.window.set(SELECTED_THREAD, "t1");
    base.host.window.set(FRAME_LAYOUT, "mobile");
    const summary = thread("t1", "checkout", "w1");
    const test = renderWithHost(
      <>
        <HeaderWidget />
        <ThreadMoreButton summary={summary} shown />
      </>,
      base,
    );
    test.client.connected();
    test.client.index({ workspaces: [workspace("w1", [folder("w1", "fe")])], threads: [summary] });
    test.flush();
    const user = userEvent.setup();
    expect(screen.queryAllByTestId("thread-header").length).toBe(0);
    // The model is in the popover only: `:model` opens the popover with its list.
    expect(screen.queryAllByTestId("model-select").length).toBe(0);
    act(() => {
      test.host.commands.run("model");
    });
    const more = await screen.findByTestId("header-more-dialog");
    expect(within(more).queryAllByTestId("model-select").length).toBe(1);
    await user.click(await screen.findByRole("option", { name: "Haiku (anthropic)" }));
    expect(test.client.callsTo("thread.set_model").map((call) => call.params)).toEqual([
      { threadId: "t1", provider: "anthropic", modelId: "haiku" },
    ]);
  });

  // spec: UI-419, UI-1984
  test("on a phone a draft folds its controls into the single top mode bar instead of stacking a second header", () => {
    const base = testHost();
    answer(base.client);
    base.host.window.set(FRAME_LAYOUT, "mobile");
    base.host.window.set(DRAFT_THREAD, { workspaceId: "w1" });
    const test = renderWithHost(<HeaderWidget />, base);
    test.client.connected();
    test.client.index({ workspaces: [workspace("w1")], threads: [] });
    test.flush();
    expect(screen.queryAllByTestId("thread-header").length).toBe(0);
  });

  // spec: UI-419, UI-980
  test("while the : line hides the ⋯, :model stays registered and opens the popover with its list once it shows", async () => {
    const base = testHost();
    answer(base.client);
    base.host.window.set(SELECTED_THREAD, "t1");
    const summary = thread("t1", "checkout", "w1");
    const more = (shown: boolean) => (
      <OmfpProvider host={base.host}>
        <ThreadMoreButton summary={summary} shown={shown} />
      </OmfpProvider>
    );
    const test = renderWithHost(<ThreadMoreButton summary={summary} shown={false} />, base);
    test.client.connected();
    test.client.index({ workspaces: [workspace("w1")], threads: [summary] });
    test.flush();
    expect(screen.queryAllByTestId("header-more").length).toBe(0);
    act(() => {
      expect(test.host.commands.run("model")).toBe(true);
    });
    test.view.rerender(more(true));
    const dialog = await screen.findByTestId("header-more-dialog");
    expect(within(dialog).queryAllByTestId("model-select").length).toBe(1);
    expect((await screen.findAllByRole("option")).map((option) => option.textContent)).toContain("Haiku (anthropic)");
  });

  // spec: UI-419
  test("renaming in the mode line: the editor takes the title's place, Enter saves, Escape leaves it as it was", async () => {
    const base = testHost();
    answer(base.client);
    const summary = thread("t1", "checkout", "w1");
    base.host.window.set(RENAMING_THREAD, "t1");
    const test = renderWithHost(<ThreadRename summary={summary} />, base);
    const user = userEvent.setup();
    const input = screen.getByTestId("title-input") as HTMLInputElement;
    expect(input.value).toBe("checkout");
    await user.clear(input);
    await user.type(input, "Fix checkout{Enter}");
    expect(test.client.callsTo("threads.update").map((call) => call.params)).toEqual([
      { threadId: "t1", title: "Fix checkout" },
    ]);
    expect([test.host.window.get(RENAMING_THREAD), screen.queryAllByTestId("title-input").length]).toEqual([
      undefined,
      0,
    ]);
    act(() => test.host.window.set(RENAMING_THREAD, "t1"));
    await user.type(screen.getByTestId("title-input"), " later{Escape}");
    expect(test.client.callsTo("threads.update").length).toBe(1);
    expect(test.host.window.get(RENAMING_THREAD)).toBeUndefined();
  });
});

describe("copying and exporting from the header", () => {
  // spec: UI-793
  test("the ⋯ popover copies and exports the whole conversation, then closes", async () => {
    const test = setup(thread("t1", "Sky", "w1"));
    test.client.thread("t1", [
      {
        kind: "history",
        session: { session_id: "s", resumed: true },
        messages: [{ role: "user", content: "Why is the sky blue?", timestamp: 1 }],
      } as ThreadEvent,
    ]);
    test.flush();
    const markdown = "# Sky\n\n## You\n\nWhy is the sky blue?\n";
    await fromMore(test.user, "copy-conversation");
    await waitFor(() => expect(screen.queryByTestId("header-more-dialog")).toBeNull());
    expect(await navigator.clipboard.readText()).toBe(markdown);
    const downloads = captureDownloads();
    try {
      await fromMore(test.user, "export-conversation");
      await waitFor(() =>
        expect(test.host.window.get(SUCCESSES).map((success) => success.text)).toEqual([
          "Copied the conversation",
          "Exported “sky.md”",
        ]),
      );
      expect(downloads.files.map((file) => file.name)).toEqual(["sky.md"]);
      expect(await downloads.files[0]?.text).toBe(markdown);
    } finally {
      downloads.restore();
    }
  });
});

// spec: UI-1741
test("a managed thread keeps conversation actions and leaves process controls with the run", async () => {
  const { user } = setup(
    thread("t1", "writer", "w1", { process: { state: "running" }, agentMethods: [], swarmId: "team" }),
  );
  const menu = within(await openMore(user));
  expect(menu.queryByTestId("process-action") === null).toBe(true);
  expect(menu.queryByTestId("copy-conversation") !== null).toBe(true);
});

// spec: UI-1730
test("a conversation-only agent never opens a Pi model picker or requests Pi controls, and a new offer takes effect", async () => {
  const basic = thread("t1", "checkout", "w1", { process: { state: "running" }, agentMethods: [] });
  const test = setup(basic);
  const dialog = await openMore(test.user);
  expect(within(dialog).queryByTestId("compact-context") === null).toBe(true);
  for (const id of ["model-select", "thinking-select", "no-models"])
    expect(screen.queryByTestId(id) === null, id).toBe(true);
  for (const method of ["thread.models", "thread.thinking_levels", "auth.models"] as const)
    expect(test.client.callsTo(method)).toHaveLength(0);
  test.client.index({
    workspaces: [workspace("w1")],
    threads: [{ ...basic, agentMethods: ["thread.compact", "thread.models", "thread.set_model"] }],
  });
  test.flush();
  await screen.findByTestId("compact-context");
  await screen.findByTestId("model-select");
  expect(test.client.callsTo("thread.models")).toHaveLength(1);
  expect(test.client.callsTo("thread.thinking_levels")).toHaveLength(0);
});

describe("compacting from the header", () => {
  // spec: UI-912, UI-910, UI-1245
  test("the ⋯ popover compacts with the focus typed, closes and says how big the context was", async () => {
    const test = setup();
    test.client.answers.set("thread.compact", () => ({ summary: "s", firstKeptEntryId: "e1", tokensBefore: 4200 }));
    await test.user.click(screen.getByTestId("header-more"));
    const dialog = await screen.findByTestId("header-more-dialog");
    await test.user.type(within(dialog).getByTestId("compaction-focus"), "the failing test");
    await test.user.click(within(dialog).getByTestId("compact-context"));
    await waitFor(() => expect(screen.queryByTestId("header-more-dialog")).toBeNull());
    await waitFor(() =>
      expect(test.host.window.get(SUCCESSES).map((success) => success.text)).toEqual([
        "Compacted the context (it held ~4.2k tokens)",
      ]),
    );
    expect(test.client.callsTo("thread.compact").map((call) => call.params)).toEqual([
      { threadId: "t1", instructions: "the failing test" },
    ]);
  });

  // spec: UI-912, UI-910
  test("while the thread works the popover's compaction is refused", async () => {
    const test = setup(thread("t1", "checkout", "w1", { settled: false }));
    await fromMore(test.user, "compact-context");
    await waitFor(() =>
      expect(test.host.window.get(ERRORS).map(({ text }) => text)).toEqual([
        "The thread is working: compact it once its turn ends (Abort ends it now)",
      ]),
    );
    expect(test.client.callsTo("thread.compact")).toEqual([]);
  });

  // spec: UI-912
  test("an archived thread's popover offers no compaction", async () => {
    const test = setup(thread("t1", "checkout", "w1", { archivedAt: 5 }));
    await test.user.click(screen.getByTestId("header-more"));
    const dialog = await screen.findByTestId("header-more-dialog");
    expect(within(dialog).queryAllByTestId("compaction").length).toBe(0);
  });
});

describe("a fork's header", () => {
  // spec: UI-664
  test("says where the thread comes from; the source's title shows it, a deleted source's title stays", async () => {
    const source = thread("t0", "checkout", "w1");
    const fork = {
      ...thread("t1", "checkout (fork)", "w1"),
      forkedFrom: { threadId: "t0", title: "old title", entryId: "e1", message: "Fix the cart" },
    };
    const test = setup(fork);
    test.client.index({ workspaces: [workspace("w1", [folder("w1", "fe")])], threads: [source, fork] });
    test.flush();
    const lineage = within(await openMore(test.user)).getByTestId("fork-lineage");
    expect(lineage.textContent).toBe("Forked from checkout at \u201cFix the cart\u201d");
    expect(lineage.getAttribute("aria-label")).toBe("Go to checkout, the thread this one was forked from");
    await test.user.click(lineage);
    expect(test.host.window.get(SELECTED_THREAD)).toBe("t0");

    cleanup();
    const again = setup(fork);
    const gone = within(await openMore(again.user)).getByTestId("fork-lineage");
    expect(gone.tagName).toBe("SPAN");
    expect(gone.textContent).toBe("Forked from old title at \u201cFix the cart\u201d");
    cleanup();
    const plain = setup();
    await openMore(plain.user);
    expect(screen.queryAllByTestId("fork-lineage").length).toBe(0);
  });
});

describe("a job's thread in the header", () => {
  // spec: UI-746
  test("a thread a job made says `job <name>` where a fork names its source, and reveals omfp:jobs", async () => {
    const made = thread("t1", "mail · 2026-11-16 07:00", "w1", {
      provenance: { createdBy: { kind: "job", job: "mail" }, client: "omfp-daemon" },
    });
    const test = setup(made);
    const mark = within(await openMore(test.user)).getByTestId("thread-job");
    expect(mark.textContent).toBe("job mail");
    expect(mark.getAttribute("aria-label")).toBe("Made by job mail: show the jobs");
    await test.user.click(mark);
    expect(test.host.window.get(REVEAL_WIDGET)).toMatchObject({ reference: "omfp:jobs", workspaceId: "w1" });
    cleanup();
    const plain = setup();
    await openMore(plain.user);
    expect(screen.queryAllByTestId("thread-job").length).toBe(0);
  });
});

async function focusBackgroundBadge(user: UserEvent): Promise<void> {
  for (let step = 0; step < 20 && document.activeElement?.getAttribute("data-testid") !== "background-badge"; step++) {
    await user.tab();
  }
  expect(document.activeElement?.getAttribute("data-testid")).toBe("background-badge");
}

describe("one meaning of job in the header", () => {
  // spec: UI-747
  test("the background badge's tooltip names background commands, not jobs", async () => {
    const test = setup();
    const events = fixtureEvents("async_bash_tool_call");
    test.client.thread("t1", events.slice(0, events.findIndex(isEvent("tool_execution_end")) + 1));
    test.flush();
    await focusBackgroundBadge(test.user);
    expect((await screen.findByTestId("background-badge-tip")).textContent).toBe(
      "1 background command runs: show them",
    );
  });
});

const maple = {
  id: "Antigravity",
  kind: "antigravity",
  account: "local",
  node: "Mac",
  access: "supervised",
  tools: "native",
  checksLogin: false,
} as const;
const away = { ...maple, id: "Away", access: "full" } as const;
const grant = "c".repeat(64);

function accessSetup(harness: NonNullable<ThreadSummary["harness"]> = maple) {
  const t = setup(thread("t1", "Panel", "w1", { harness, agentMethods: [] }));
  t.client.answers.set("handoffs.list", () => ({ targets: [], links: [] }));
  return t;
}

// spec: UI-1783
test("the native handoff keeps taps away from shifting controls as the two lists arrive", async () => {
  const t = accessSetup();
  t.client.answers.delete("handoffs.list");
  t.client.thread("t1", fixtureEvents("text_reply"));
  t.flush();
  await fromMore(t.user, "handoff-open");
  const dialog = within(await screen.findByTestId("handoff-dialog"));
  expect(dialog.queryByTestId("handoff-last") === null).toBe(true);
  await act(async () => t.client.callsTo("handoffs.list").at(-1)?.resolve({ targets: [], links: [] }));
  expect(dialog.queryByTestId("handoff-last") === null).toBe(true);
  expect(dialog.queryByTestId("handoff-target") === null).toBe(true);
  act(() =>
    t.client
      .callsTo("harnesses.list")
      .at(-1)
      ?.resolve({ profiles: [{ identity: away, offer: grant }] }),
  );
  await t.user.click(await dialog.findByTestId("handoff-last"));
  expect((dialog.getByRole("textbox") as HTMLTextAreaElement).value).toContain("Assistant");
  expect(dialog.getByTestId("handoff-target").textContent).toContain("Select account");
  expect(t.client.callsTo("harnesses.handoff")).toHaveLength(0);
});

// spec: UI-1783
test("the native handoff can be closed while loading and recovers when the profile read fails", async () => {
  const t = accessSetup();
  await fromMore(t.user, "handoff-open");
  await t.user.click(within(await screen.findByTestId("handoff-dialog")).getByRole("button", { name: "Close" }));
  expect(screen.queryByTestId("handoff-dialog") === null).toBe(true);
  await fromMore(t.user, "handoff-open");
  await act(async () => t.client.callsTo("harnesses.list").at(-1)?.reject(new Error("unavailable")));
  expect((await screen.findByTestId("handoff-dialog")).querySelector("[role=alert]") !== null).toBe(true);
  expect(screen.queryByTestId("handoff-access") === null).toBe(true);
  expect(screen.getByTestId("handoff-target").textContent).toContain("Select account");
});

// spec: UI-1769
test("the saved access control explains missing Full YOLO on this machine without changing or sending anything", async () => {
  const t = accessSetup();
  t.client.answers.set("harnesses.list", () => ({
    profiles: [maple, { ...away, account: "another" }, { ...away, node: "other" }, { ...away, kind: "codex" }].map(
      (identity, i) => ({ identity, offer: String(i).repeat(64) }),
    ),
  }));
  const button = screen.getByRole("button", { name: /Access.*Supervised/ });
  await t.user.click(button);
  const info = await screen.findByTestId("handoff-access");
  expect(info.textContent).toContain("No matching Full YOLO profile");
  expect(info.textContent).toContain("harnesses.json");
  expect(info.textContent).toContain("native tools");
  expect(screen.queryByTestId("access-choice")).toBeNull();
  expect(screen.getByTestId("handoff-target").textContent).toContain("Select account");
  expect(screen.getByTestId("handoff-send").hasAttribute("disabled")).toBe(true);
  await t.user.keyboard("{Escape}");
  expect(t.host.window.get(SELECTED_THREAD)).toBe("t1");
  expect(t.client.callsTo("harnesses.handoff")).toHaveLength(0);
  expect(t.client.callsTo("thread.prompt")).toHaveLength(0);
  expect(t.client.callsTo("threads.update")).toHaveLength(0);
});

// spec: UI-1769, UI-1770
test("the access command offers a matching mode and requires a separate click, excerpt and send for a linked chat", async () => {
  const t = accessSetup();
  t.client.answers.set("harnesses.list", () => ({ profiles: [{ identity: away, offer: grant }] }));
  expect(t.host.commands.run("thread.access", ["different"])).toBe(false);
  act(() => {
    expect(t.host.commands.run("access")).toBe(true);
  });
  const choice = await screen.findByTestId("access-choice");
  expect(choice.textContent).toContain("Full YOLO");
  expect(choice.textContent).toContain("Away");
  expect(screen.getByTestId("handoff-access").textContent).toContain("linked chat");
  expect(screen.getByTestId("handoff-target").textContent).toContain("Select account");
  expect(screen.queryByTestId("handoff-choice")).toBeNull();
  await t.user.click(choice);
  expect(screen.getByTestId("handoff-target").textContent).toContain("Away · Antigravity · local · Mac · Full YOLO");
  expect(screen.getByRole("alert").textContent).toContain("without asking");
  await t.user.type(screen.getByRole("textbox"), "Review the plan");
  expect(t.client.callsTo("harnesses.handoff")).toHaveLength(0);
  expect(t.host.window.get(SELECTED_THREAD)).toBe("t1");
  await t.user.click(screen.getByTestId("handoff-send"));
  expect(t.client.callsTo("harnesses.handoff").map((c) => c.params)).toEqual([
    {
      workspaceId: "w1",
      sourceThreadId: "t1",
      prompt: "Review the plan",
      offer: grant,
      access: "full",
      context: "chat",
    },
  ]);
  expect(t.client.callsTo("thread.prompt")).toHaveLength(0);
  expect(t.client.callsTo("threads.update")).toHaveLength(0);
});

// spec: UI-1769
test("a full chat can choose supervised access without relabelling the running profile", async () => {
  const t = accessSetup(away);
  t.client.answers.set("harnesses.list", () => ({ profiles: [{ identity: maple, offer: grant }] }));
  await t.user.click(within(await openMore(t.user)).getByTestId("handoff-open"));
  const choice = await screen.findByTestId("access-choice");
  expect(choice.textContent).toContain("Supervised");
  await t.user.click(choice);
  expect(screen.getByTestId("handoff-target").textContent).toContain("Supervised");
  expect(screen.queryByRole("alert")).toBeNull();
  expect(t.client.callsTo("harnesses.handoff")).toHaveLength(0);
  expect(screen.getByTestId("harness-account").textContent).toContain("Full YOLO");
});

// spec: UI-1769
test("an ambiguous or invalid catalog never selects an access profile", async () => {
  const t = accessSetup();
  t.client.answers.set("harnesses.list", () => ({
    profiles: [
      { identity: away, offer: grant },
      { identity: { ...away, id: "Also" }, offer: "a".repeat(64) },
    ],
  }));
  await t.user.click(screen.getByTestId("harness-account"));
  expect((await screen.findByTestId("handoff-access")).textContent).toContain("Choose a Full YOLO profile");
  expect(screen.queryByTestId("access-choice")).toBeNull();
  await t.user.keyboard("{Escape}");
  t.client.answers.set("harnesses.list", () => ({ profiles: [{ identity: away, offer: "invalid" }] }));
  await t.user.click(screen.getByTestId("harness-account"));
  expect((await screen.findByRole("alert")).textContent).toContain("Cannot read the harness list");
  expect(screen.queryByTestId("handoff-access")).toBeNull();
  expect(screen.queryByTestId("access-choice")).toBeNull();
  expect(t.client.callsTo("harnesses.handoff")).toHaveLength(0);
});

// spec: UI-1768
test("the header shows a matching profile and harness name once, keeping the account and machine", () => {
  setup(
    thread("t1", "Panel", "w1", {
      harness: {
        id: "Antigravity",
        kind: "antigravity",
        account: "local",
        node: "Mac",
        access: "supervised",
        tools: "native",
        checksLogin: false,
      },
      agentMethods: [],
    }),
  );
  const chip = screen.getByTestId("harness-account");
  expect(chip.textContent).toBe("Antigravity · local · Mac · Supervised");
  expect(chip.title).toContain("Native tools only");
});

// spec: UI-388, UI-1764
test("a native thread mentioning /login keeps its own sign-in instructions and never offers a Pi login", async () => {
  const t = setup(
    thread("t1", "checkout", "w1", {
      harness: {
        id: "Work",
        account: "work",
        node: "laptop",
        access: "full",
        kind: "codex",
        tools: "native",
        checksLogin: true,
      },
      process: { state: "failed", message: "Run /login in the native client" },
      agentMethods: [],
    }),
  );
  const dialog = await openMore(t.user);
  expect(dialog.textContent).toContain("Codex CLI");
  expect(within(dialog).queryAllByTestId("header-login")).toHaveLength(0);
  expect(t.client.callsTo("auth.providers")).toHaveLength(0);
});

// spec: UI-1739
test("handoff requires a destination and a typed excerpt, then a link opens the original", async () => {
  const source = thread("t1", "Private plan", "w1");
  const t = setup(source);
  const identity = {
    id: "Home",
    account: "personal",
    node: "laptop",
    access: "full",
    kind: "claude",
    tools: "native",
    checksLogin: true,
  } as const;
  const offer = "b".repeat(64);
  t.client.answers.set("harnesses.list", () => ({ profiles: [{ offer, identity }] }));
  const created = thread("t2", "New thread", "w1", {
    harness: identity,
    agentMethods: [],
    provenance: { createdBy: { kind: "user", handoffFrom: source.id } },
  });
  t.client.answers.set("harnesses.handoff", () => created);
  await t.user.click(within(await openMore(t.user)).getByTestId("handoff-open"));
  const dialog = within(await screen.findByTestId("handoff-dialog"));
  const prompt = dialog.getByRole("textbox");
  expect((prompt as HTMLTextAreaElement).value).toBe("");
  await t.user.type(prompt, "Review one file");
  expect((dialog.getByTestId("handoff-send") as HTMLButtonElement).disabled).toBe(true);
  await t.user.click(within(dialog.getByTestId("handoff-target")).getByRole("button"));
  await t.user.click(await screen.findByRole("option", { name: /Home.*personal.*laptop.*Full YOLO/i }));
  expect(dialog.getByTestId("handoff-target").textContent).toContain("personal · laptop · Full YOLO");
  expect(dialog.getByTestId("handoff-choice").textContent).toContain("Native tools only");
  expect(dialog.getByRole("alert").textContent).toContain("local user");
  await t.user.click(dialog.getByTestId("handoff-send"));
  expect(t.client.callsTo("harnesses.handoff").map((c) => c.params)).toEqual([
    {
      workspaceId: "w1",
      sourceThreadId: "t1",
      prompt: "Review one file",
      access: "full",
      offer,
      context: "chat",
    },
  ]);
  expect(t.host.window.get(SELECTED_THREAD)).toBe("t2");
  expect(t.client.callsTo("threads.fork")).toHaveLength(0);
  t.client.index({ workspaces: [workspace("w1", [folder("w1", "fe")])], threads: [source, created] });
  t.flush();
  const link = within(await openMore(t.user)).getByRole("button", { name: /return to private plan/i });
  expect(link.textContent).toContain("Handed off from Private plan");
  await t.user.click(link);
  expect(t.host.window.get(SELECTED_THREAD)).toBe("t1");
});

// spec: UI-1739
test("an unknown handoff result keeps the source visible and prevents an immediate second send", async () => {
  const t = setup();
  t.client.answers.set("harnesses.list", () => ({ profiles: [] }));
  t.client.answers.set("harnesses.handoff", () => thread("elsewhere", "Other", "w2"));
  await t.user.click(within(await openMore(t.user)).getByTestId("handoff-open"));
  const dialog = within(await screen.findByTestId("handoff-dialog"));
  await t.user.click(within(dialog.getByTestId("handoff-target")).getByRole("button"));
  await t.user.click(await screen.findByRole("option", { name: /Pi.*Supervised/ }));
  const prompt = dialog.getByRole("textbox");
  await t.user.type(prompt, "Check the UI");
  await t.user.click(dialog.getByTestId("handoff-send"));
  expect(dialog.getByRole("alert").textContent).toContain("may have started");
  expect((prompt as HTMLTextAreaElement).value).toBe("Check the UI");
  expect((dialog.getByTestId("handoff-send") as HTMLButtonElement).disabled).toBe(true);
  expect(t.host.window.get(SELECTED_THREAD)).toBe("t1");
});

// spec: UI-1754
test("the handoff keeps the selected text editable while the source receives another reply", async () => {
  const t = setup();
  t.client.thread("t1", [
    {
      kind: "history",
      session: { session_id: "s", resumed: true },
      messages: [
        { role: "user", content: "Where were we?" },
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "private" },
            { type: "text", text: "Review changes" },
          ],
        },
      ],
    },
  ]);
  t.flush();
  t.client.answers.set("harnesses.list", () => ({ profiles: [] }));
  await t.user.click(within(await openMore(t.user)).getByTestId("handoff-open"));
  const dialog = within(await screen.findByTestId("handoff-dialog"));
  const editor = dialog.getByRole("textbox") as HTMLTextAreaElement;
  await t.user.click(dialog.getByRole("button", { name: "Last exchange" }));
  expect(editor.value).toBe("You\nWhere were we?\n\nAssistant\nReview changes");
  await t.user.type(editor, " here");
  t.client.thread("t1", [
    {
      kind: "history",
      session: { session_id: "s", resumed: true },
      messages: [{ role: "user", content: "late message" }],
    },
  ]);
  t.flush();
  expect(editor.value.endsWith("Review changes here")).toBe(true);
  expect(t.client.callsTo("harnesses.handoff")).toHaveLength(0);
  expect(dialog.queryByRole("button", { name: "Recent chat" })).toBeNull();
  await t.user.clear(editor);
  await t.user.click(dialog.getByRole("button", { name: "Recent chat" }));
  expect(editor.value).toBe("You\nlate message");
});

// spec: UI-1978
test("the whole chat goes along without a note, and leaving it out says so and asks for text", async () => {
  const t = accessSetup();
  t.client.answers.set("harnesses.list", () => ({ profiles: [{ identity: away, offer: grant }] }));
  t.client.answers.set("harnesses.handoff", () => thread("elsewhere", "Other", "w2"));
  await fromMore(t.user, "handoff-open");
  const dialog = within(await screen.findByTestId("handoff-dialog"));
  await t.user.click(await dialog.findByTestId("access-choice"));
  const whole = dialog.getByRole("checkbox", { name: "Include the whole chat" }) as HTMLInputElement;
  const send = dialog.getByTestId("handoff-send") as HTMLButtonElement;
  expect(whole.checked).toBe(true);
  await t.user.click(whole);
  expect(send.disabled).toBe(true);
  expect(dialog.getByRole("status").textContent).toContain("only the text");
  await t.user.click(whole);
  expect(send.disabled).toBe(false);
  await t.user.click(send);
  expect(t.client.callsTo("harnesses.handoff").map((c) => c.params)).toEqual([
    {
      workspaceId: "w1",
      sourceThreadId: "t1",
      prompt: "Continue where this chat stopped.",
      offer: grant,
      access: "full",
      context: "chat",
    },
  ]);
});

// spec: UI-1757
test("copy the running chat as a clean link without a login or the current view launch options", async () => {
  const t = setup(thread("t1", "Sensitive title", "w1"));
  const original = location.href;
  try {
    history.replaceState(null, "", "/app/test/reader?standalone=1#token=omitted&prompt=private");
    await fromMore(t.user, "copy-chat-link");
    await waitFor(async () => expect(await navigator.clipboard.readText()).toBe(`${location.origin}/#thread=t1`));
    expect(t.client.callsTo("harnesses.handoff")).toHaveLength(0);
    expect(t.client.callsTo("handoffs.send")).toHaveLength(0);
  } finally {
    history.replaceState(null, "", original);
  }
});

// spec: UI-2051
test("native drafts and threads offer reasoning selection on desktop and phone", async () => {
  const user = userEvent.setup();
  const draftTest = testHost();
  const profile = { identity: away, offer: grant };
  draftTest.client.answers.set("harnesses.list", () => ({ profiles: [profile] }));
  draftTest.client.answers.set("harnesses.create", () =>
    thread("t-native", "New", "w1", {
      harness: away,
      agentMethods: ["thread.thinking_levels", "thread.set_thinking"],
    }),
  );
  draftTest.client.index({ workspaces: [workspace("w1")], threads: [] });
  draftTest.host.window.set(DRAFT_THREAD, { workspaceId: "w1", harness: profile });
  renderWithHost(<HeaderWidget widgetId="header" instanceId="h1" />, draftTest);
  await choose(user, "draft-thinking-select", "xhigh");
  expect(draftTest.host.window.get(DRAFT_THREAD)).toEqual({
    workspaceId: "w1",
    harness: profile,
    thinkingLevel: "xhigh",
  });
  cleanup();

  // Desktop native thread: reasoning select sits directly in the header row (both running and stopped).
  const stoppedNative = thread("t-stop", "Stopped native", "w1", {
    harness: away,
    process: { state: "stopped" },
    agentMethods: ["thread.thinking_levels", "thread.set_thinking"],
  });
  const stoppedTest = setup(stoppedNative);
  stoppedTest.client.answers.set("thread.state", () => ({ thinkingLevel: "high" }));
  stoppedTest.flush();
  await waitFor(() =>
    expect(within(screen.getByTestId("thinking-select")).getByRole("button").textContent).toContain("high"),
  );
  expect(stoppedTest.client.callsTo("thread.thinking_levels")).toHaveLength(0);
  await choose(stoppedTest.user, "thinking-select", "xhigh");
  expect(stoppedTest.client.callsTo("thread.set_thinking").map((c) => c.params)).toEqual([
    { threadId: "t-stop", level: "xhigh" },
  ]);
  cleanup();

  // Phone draft: the mode bar holds the draft's controls, so the reasoning select sits there (UI-1984).
  const barTest = testHost();
  barTest.client.answers.set("harnesses.list", () => ({ profiles: [profile] }));
  barTest.client.index({ workspaces: [workspace("w1")], threads: [] });
  const draft = { workspaceId: "w1", harness: profile };
  barTest.host.window.set(FRAME_LAYOUT, "mobile");
  barTest.host.window.set(DRAFT_THREAD, draft);
  renderWithHost(<DraftModeControls draft={draft} />, barTest);
  await choose(user, "draft-thinking-select", "low");
  expect(barTest.host.window.get(DRAFT_THREAD)).toEqual({ ...draft, thinkingLevel: "low" });
  cleanup();

  // Phone native thread: reasoning select is available inside the ⋯ popover.
  const phoneTest = testHost();
  const runningNative = thread("t-phone", "Phone native", "w1", {
    harness: away,
    process: { state: "running" },
    agentMethods: ["thread.thinking_levels", "thread.set_thinking"],
  });
  phoneTest.client.answers.set("thread.state", () => ({ thinkingLevel: "medium" }));
  phoneTest.client.answers.set("thread.thinking_levels", () => ({
    levels: ["low", "medium", "high", "xhigh", "max"],
  }));
  phoneTest.client.answers.set("thread.set_thinking", () => ({}));
  phoneTest.client.index({ workspaces: [workspace("w1")], threads: [runningNative] });
  phoneTest.host.window.set(FRAME_LAYOUT, "mobile");
  renderWithHost(<ThreadMoreButton summary={runningNative} shown />, phoneTest);
  phoneTest.client.connected();
  phoneTest.flush();
  const phoneUser = userEvent.setup();
  const more = await openMore(phoneUser);
  await waitFor(() =>
    expect(within(within(more).getByTestId("thinking-select")).getByRole("button").textContent).toContain("medium"),
  );
  await choose(phoneUser, "thinking-select", "xhigh");
  expect(phoneTest.client.callsTo("thread.set_thinking").map((c) => c.params)).toEqual([
    { threadId: "t-phone", level: "xhigh" },
  ]);
});
