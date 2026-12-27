/** L4: the squares the chat shows of an agent's work, what they open, and the Thinking tab's widget beside them. */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { AgentMessage, AssistantContent, ThreadEvent } from "@omfp/core";
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { findRule, parseCss } from "../../../../kit/test/support/css.ts";
import { SHOW_IO } from "../../../src/sdk/index.ts";
import { ChatWidget, ThinkingWidget, TranscriptWidget } from "../../../src/widgets/chat/index.ts";
import { fixtureEvents, isEvent } from "./fixtures.ts";
import { renderThread, THREAD } from "./harness.tsx";
import { fakeLayout, pagedLayout } from "./layout.ts";

let restoreLayout: () => void = () => {};
beforeEach(() => {
  restoreLayout = fakeLayout();
});
afterEach(() => {
  cleanup();
  restoreLayout();
});

const history = (messages: AgentMessage[]): ThreadEvent => ({
  kind: "history",
  session: { session_id: "s", resumed: true },
  messages,
});
const bash = (id: string, command: string): AssistantContent => ({
  type: "toolCall",
  id,
  name: "bash",
  arguments: { command },
});
const result = (toolCallId: string, text: string, isError = false): AgentMessage => ({
  role: "toolResult",
  toolCallId,
  toolName: "bash",
  timestamp: 4_000,
  isError,
  content: [{ type: "text", text }],
});

/** A thought, two commands with their output, one failed, a bare native call, then an answer. */
const WORK = history([
  { role: "user", content: "Check it" },
  {
    role: "assistant",
    timestamp: 1_000,
    content: [{ type: "thinking", thinking: "**Finding the tests**\n\nThey may be in packages." }, bash("a", "ls")],
  },
  result("a", "packages"),
  { role: "assistant", timestamp: 3_500, content: [bash("b", "just check")] },
  result("b", "lint failed", true),
  { role: "assistant", content: [{ type: "toolCall", id: "c", name: "claude.Read" }] },
  { ...result("c", "completed"), toolName: "claude.Read" },
  { role: "assistant", content: [{ type: "text", text: "One check failed." }] },
]);

const marks = () => screen.getAllByRole("option");
const mark = (index: number): HTMLElement => {
  const found = marks()[index];
  if (found === undefined) throw new Error(`Missing square ${index}`);
  return found;
};
const cards = () => screen.queryAllByTestId("tool-card").map((card) => card.dataset.call);

describe("squares", () => {
  // spec: UI-2130, UI-1990, UI-1991
  test("an agent's thinking and calls are one strip by default, with no card or thinking block", () => {
    renderThread(<ChatWidget />, [WORK], undefined, false);
    const strip = screen.getByRole("listbox", { name: "4 steps, 1 failed" });
    expect(cards()).toEqual([]);
    expect(screen.queryAllByTestId("thinking")).toHaveLength(0);
    expect(
      within(strip)
        .getAllByRole("option")
        .map((option) => option.getAttribute("aria-label")),
    ).toEqual([
      "Finding the tests · 1 of 4",
      "bash · completed · 3.0 s · 2 of 4",
      "bash · failed · 500 ms · 3 of 4",
      "claude.Read · completed · Duration unavailable · 4 of 4",
    ]);
    expect(marks().map((option) => option.dataset.outcome)).toEqual(["completed", "completed", "failed", "completed"]);
    expect(marks().map((option) => option.style.getPropertyValue("--omfp-activity-seconds"))).toEqual([
      "1",
      "3",
      "1",
      "1",
    ]);
    expect(screen.getByText("One check failed.")).toBeDefined();
  });

  // spec: UI-2130, UI-146
  test("the live end of a strip is a running square, before the first word and through its call", () => {
    const events = fixtureEvents("bash_tool_call");
    const calls = events.findIndex(isEvent("message_update", "toolcall_start"));
    const test = renderThread(<ChatWidget />, events.slice(0, calls + 1), undefined, false);
    expect(mark(-1 + marks().length).dataset.outcome).toBe("running");
    expect(screen.getByRole("listbox").getAttribute("aria-label")).toContain("1 running");
    // The square stands for the caret.
    expect(document.querySelector(".omfp-caret")).toBeNull();
    test.client.thread(THREAD, events);
    test.flush();
    expect(marks().length).toBeGreaterThan(0);
    expect(marks().map((option) => option.dataset.outcome)).not.toContain("running");

    const chat = parseCss(readFileSync(new URL("../../../src/widgets/chat/chat.css", import.meta.url), "utf8"));
    const running = '.omfp-tool-strip__mark[data-outcome="running"]';
    const blinking = chat.filter((rule) => rule.selector.includes(running) && rule.declarations.has("animation"));
    expect(blinking.map((rule) => rule.selector)).toEqual([`:root[data-motion="full"] ${running}`]);
    expect(findRule(chat, blinking[0]?.at ?? [], running).declarations.get("box-shadow")).toContain("currentColor");
  });

  // spec: UI-2131, UI-694
  test("a press opens what a square stands for under the strip and closes it; a bare call opens nothing", async () => {
    const user = userEvent.setup();
    renderThread(<ChatWidget />, [WORK], undefined, false);
    await user.click(mark(2));
    expect(cards()).toEqual(["b"]);
    expect(screen.getByTestId("tool-card").textContent).toContain("lint failed");
    await user.click(mark(0));
    expect(screen.getByTestId("thinking").textContent).toContain("They may be in packages.");
    // In the strip's order, wherever they were opened from.
    expect([...(screen.getByTestId("steps").children ?? [])].map((child) => child.getAttribute("data-testid"))).toEqual(
      [null, "thinking", "tool-card"],
    );
    await user.click(mark(3));
    expect(cards()).toEqual(["b"]);
    expect(mark(3).dataset.opens).toBeUndefined();
    // Its own head closes it, and so does its square.
    await user.click(within(screen.getByTestId("tool-card")).getByTestId("toggle"));
    expect(cards()).toEqual([]);
    await user.click(mark(0));
    expect(screen.queryAllByTestId("thinking")).toHaveLength(0);
  });

  // spec: UI-2131
  test("Enter and Space open the inspected square, and the strip keeps the focus", () => {
    renderThread(<ChatWidget />, [WORK], undefined, false);
    const strip = screen.getByRole("listbox");
    act(() => strip.focus());
    fireEvent.keyDown(strip, { key: "ArrowRight" });
    fireEvent.keyDown(strip, { key: "Enter" });
    expect(cards()).toEqual(["a"]);
    expect(document.activeElement === strip).toBe(true);
    fireEvent.keyDown(strip, { key: " " });
    expect(cards()).toEqual([]);
  });

  // spec: UI-2131
  test("an opened call stays open while the strip grows and settles", async () => {
    const user = userEvent.setup();
    const events = fixtureEvents("bash_tool_call");
    const started = events.findIndex(isEvent("tool_execution_start"));
    const test = renderThread(<ChatWidget />, events.slice(0, started + 1), undefined, false);
    const live = marks().find((option) => option.dataset.outcome === "running" && option.dataset.call !== undefined);
    if (live === undefined) throw new Error("Missing the running call's square");
    await user.click(live);
    const [opened] = cards();
    expect(opened).toBe(live.dataset.call);
    test.client.thread(THREAD, events);
    test.flush();
    expect(cards()).toEqual([opened]);
  });

  // spec: UI-2131, UI-730, UI-736
  test("a search visit opens the thinking that matches behind a square", async () => {
    const { host } = renderThread(<TranscriptWidget />, [WORK], undefined, false);
    act(() => {
      host.commands.run("nav.search");
    });
    await act(async () => {
      fireEvent.change(screen.getByLabelText("Search conversation"), { target: { value: "in packages" } });
    });
    expect(screen.getByTestId("conversation-search").querySelector("[role=status]")?.textContent).toBe("1 / 1");
    expect(screen.getByTestId("thinking").textContent).toContain("They may be in packages.");
    // The call's output is not searched, so its card stays behind its square.
    expect(cards()).toEqual([]);
  });

  // spec: UI-2130, UI-1060
  test("the user's own command keeps its card", () => {
    renderThread(
      <ChatWidget />,
      [history([{ role: "bashExecution", command: "ls", output: "a.ts", exitCode: 0, timestamp: 1 } as AgentMessage])],
      undefined,
      false,
    );
    expect(screen.getAllByTestId("tool-card")).toHaveLength(1);
    expect(screen.queryAllByRole("option")).toHaveLength(0);
  });

  // spec: UI-2132
  test("with the I/O shown every call has its card again, and back", () => {
    const { host } = renderThread(<ChatWidget />, [WORK], undefined, false);
    act(() => host.window.set(SHOW_IO, true));
    expect(cards()).toEqual(["a", "b"]);
    expect(screen.getAllByTestId("thinking")).toHaveLength(1);
    act(() => host.window.set(SHOW_IO, false));
    expect(cards()).toEqual([]);
    expect(marks()).toHaveLength(4);
  });

  // spec: UI-2132, UI-042
  test("switching while scrolled up keeps the message being read where it is", () => {
    const restore = pagedLayout(() => 100);
    try {
      const { host, flush } = renderThread(
        <TranscriptWidget />,
        [
          history([
            { role: "user", content: "Go" },
            ...Array.from({ length: 10 }, (_, index): AgentMessage[] => [
              { role: "assistant", content: [bash(`c${index}`, "ls")] },
              result(`c${index}`, "a.ts"),
            ]).flat(),
            ...Array.from({ length: 30 }, (_, index): AgentMessage => ({ role: "user", content: `later ${index}.` })),
          ]),
        ],
        undefined,
        false,
      );
      const element = screen.getByTestId("transcript");
      const top = (text: string) =>
        screen.getByText(text).closest("[data-testid=transcript-item]")?.getBoundingClientRect().top;
      fireEvent.wheel(element, { deltaY: -120 });
      element.scrollTop = 1_000;
      fireEvent.scroll(element);
      expect(element.dataset.pinned).toBe("false");
      const reading = "later 9.";
      const before = top(reading);
      expect(before).toBeNumber();
      for (const showIo of [true, false]) {
        act(() => host.window.set(SHOW_IO, showIo));
        flush();
        expect([top(reading), element.dataset.pinned]).toEqual([before, "false"]);
      }
      // Reading a call's card, whose row goes into the strip of the calls around it: the strip takes its place.
      act(() => host.window.set(SHOW_IO, true));
      flush();
      const rowTop = (key: string) =>
        element.querySelector<HTMLElement>(`[data-key="${key}"]`)?.getBoundingClientRect().top;
      element.scrollTop = 500;
      fireEvent.scroll(element);
      flush();
      element.scrollTop += rowTop("m9") ?? Number.NaN;
      fireEvent.scroll(element);
      flush();
      expect(rowTop("m9")).toBe(0);
      act(() => host.window.set(SHOW_IO, false));
      flush();
      expect([rowTop("m9"), rowTop("m1")]).toEqual([undefined, 0]);
    } finally {
      restore();
    }
  });
});

// spec: UI-2130
test("thinking has a color of its own beside each harness's read, edit, write and command", () => {
  const tools = [
    ...["read", "edit", "write", "bash"],
    ...["claude.Read", "claude.Edit", "claude.Write", "claude.Bash"],
    ...["codex.commandExecution", "codex.fileChange"],
    ...["antigravity.read", "antigravity.edit", "antigravity.execute"],
  ];
  const thought: AssistantContent = { type: "thinking", thinking: "Hm." };
  const calls = tools.map((name): AssistantContent => ({ type: "toolCall", id: name, name, arguments: { path: "a" } }));
  renderThread(<ChatWidget />, [history([{ role: "assistant", content: [thought, ...calls] }])], undefined, false);
  const [own, ...others] = marks().map((each) => each.dataset.ink);
  expect(others).toHaveLength(tools.length);
  expect(others).not.toContain(own);
});

describe("omfp:thinking", () => {
  // spec: UI-2133
  test("shows everything beside a chat of squares, scrolled on its own", () => {
    const { host } = renderThread(
      <>
        <ChatWidget />
        <ThinkingWidget />
      </>,
      [WORK],
      undefined,
      false,
    );
    const chat = within(screen.getByTestId("thread"));
    const whole = within(screen.getByTestId("thinking-view"));
    expect(chat.queryAllByTestId("tool-card")).toHaveLength(0);
    expect(whole.getAllByTestId("tool-card").map((card) => card.dataset.call)).toEqual(["a", "b"]);
    expect(whole.getAllByTestId("thinking")).toHaveLength(1);
    fireEvent.wheel(whole.getByTestId("transcript"), { deltaY: -100 });
    expect(whole.getByTestId("transcript").dataset.pinned).toBe("false");
    expect(chat.getByTestId("transcript").dataset.pinned).toBe("true");
    // The chat's choice is the chat's alone.
    act(() => host.window.set(SHOW_IO, true));
    expect(chat.getAllByTestId("tool-card")).toHaveLength(2);
    expect(whole.getAllByTestId("tool-card")).toHaveLength(2);
  });
});
