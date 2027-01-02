/** L4: `omfp:transcript` over recorded fixtures. */

import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { JsonObject, ThreadEvent } from "@omfp/core";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type ReactNode, useEffect, useState } from "react";
import { findRule, parseCss } from "../../../../kit/test/support/css.ts";
import {
  SELECTED_THREAD,
  type ShellSlotProps,
  ShellSlotScope,
  scopesAt,
  type TranscriptView,
  useTranscriptView,
} from "../../../src/sdk/index.ts";
import { TranscriptWidget } from "../../../src/widgets/chat/index.ts";
import { pinKey } from "../../../src/widgets/chat/state.ts";
import { renderWithHost } from "../../support/host.tsx";
import { installResizeObserver, resize } from "../../support/resize.ts";
import { fixtureEvents, isEvent } from "./fixtures.ts";
import { ManualClock, renderThread, THREAD } from "./harness.tsx";
import { fakeLayout, hiddenRows, LIST_TOP, pagedLayout } from "./layout.ts";
import "../../../../kit/test/support/mermaid.ts";

let restoreLayout: () => void = () => {};
beforeEach(() => {
  restoreLayout = fakeLayout();
});
afterEach(() => {
  cleanup();
  restoreLayout();
});

const transcript = () => screen.getByTestId("transcript");

/** A history of `count` user messages. */
function longHistory(count: number): ThreadEvent[] {
  return [
    {
      kind: "history",
      session: { session_id: "s", resumed: true },
      messages: Array.from({ length: count }, (_, index) => ({ role: "user" as const, content: `message ${index}` })),
    },
  ];
}

/** Sets the scroll metrics happy-dom does not compute and fires `scroll`. */
function scrollTo(element: HTMLElement, scrollTop: number, scrollHeight: number, clientHeight = 600): void {
  Object.defineProperty(element, "scrollHeight", { configurable: true, value: scrollHeight });
  Object.defineProperty(element, "clientHeight", { configurable: true, value: clientHeight });
  element.scrollTop = scrollTop;
  fireEvent.scroll(element);
}

/** A stand-in for the CSS Custom Highlight API, which happy-dom lacks: a highlight is a set of ranges. */
class FakeHighlight extends Set<Range> {
  priority = 0;
  constructor(...ranges: Range[]) {
    super(ranges);
  }
}

/** Installs {@link FakeHighlight} and a `CSS.highlights` registry; call `restore` to remove them. */
function installHighlights(): { registry: Map<string, FakeHighlight>; restore: () => void } {
  const registry = new Map<string, FakeHighlight>();
  const saved = ["CSS", "Highlight"].map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
  Object.defineProperty(globalThis, "CSS", { configurable: true, value: { highlights: registry } });
  Object.defineProperty(globalThis, "Highlight", { configurable: true, value: FakeHighlight });
  return {
    registry,
    restore: () => {
      for (const [name, descriptor] of saved) {
        if (descriptor === undefined) {
          Reflect.deleteProperty(globalThis, name);
        } else {
          Object.defineProperty(globalThis, name, descriptor);
        }
      }
    },
  };
}

/** A conversation with the query "plan" in user text, Markdown prose, inline code, a code block and thinking. */
const PLANS: ThreadEvent = {
  kind: "history",
  session: { session_id: "s", resumed: true },
  messages: [
    { role: "user", content: "Find the plan" },
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "plan inside thinking" },
        { type: "text", text: "The **plan** calls `plan()`:\n\n```js\nconst plan = 1;\n```\n\nPLAN done." },
      ],
    },
    { role: "user", content: "nothing here" },
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "another plan" },
        { type: "text", text: "ok" },
      ],
    },
  ],
};

/** Opens the conversation search and types `query`. */
async function search(run: (id: string) => void, query: string): Promise<HTMLElement> {
  act(() => {
    run("nav.search");
  });
  const input = screen.getByLabelText("Search conversation");
  await act(async () => {
    fireEvent.change(input, { target: { value: query } });
  });
  return input;
}

/** Presses `key` in the search field and lets the highlights repaint. */
async function press(input: HTMLElement, key: string, shiftKey = false): Promise<void> {
  await act(async () => {
    fireEvent.keyDown(input, { key, shiftKey });
  });
}

const searchStatus = () => screen.getByTestId("conversation-search").querySelector("[role=status]")?.textContent;

describe("transcript", () => {
  // spec: UI-095, UI-730
  test("search stays in this conversation and visits matching messages", () => {
    const test = renderThread(<TranscriptWidget />, longHistory(5));
    act(() => {
      test.host.commands.run("nav.search");
    });
    const input = screen.getByLabelText("Search conversation");
    fireEvent.change(input, { target: { value: "message" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(screen.getByTestId("conversation-search").textContent).toContain("2 / 5");
    fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    expect(screen.getByTestId("conversation-search").textContent).toContain("1 / 5");
    fireEvent.change(input, { target: { value: "message 2" } });
    expect(screen.getByTestId("conversation-search").textContent).toContain("1 / 1");
    expect(transcript().dataset.pinned).toBe("false");
    fireEvent.keyDown(input, { key: "Escape" });
    expect(document.activeElement?.getAttribute("data-index")).toBe("2");
    act(() => {
      test.host.commands.run("nav.search");
    });
    fireEvent.change(screen.getByLabelText("Search conversation"), { target: { value: "not present" } });
    expect(screen.getByTestId("conversation-search").textContent).toContain("0 / 0");
    fireEvent.keyDown(screen.getByLabelText("Search conversation"), { key: "Escape" });
    expect(screen.queryByTestId("conversation-search")).toBeNull();
  });

  // spec: UI-736
  test("search highlights every occurrence in prose, code and thinking, visits each, expands thinking, Escape clears", async () => {
    const highlights = installHighlights();
    try {
      const test = renderThread(<TranscriptWidget />, [PLANS]);
      const input = await search((id) => test.host.commands.run(id), "plan");
      const marked = (name: string) => [...(highlights.registry.get(name) ?? [])].map((range) => range.toString());
      const current = () => [...(highlights.registry.get("omfp-search-current") ?? [])][0];
      const inside = (selector: string) => current()?.startContainer.parentElement?.closest(selector) != null;
      // The first match is current; the others and the collapsed thinking blocks that match ("Thought") are marked.
      expect(searchStatus()).toBe("1 / 3");
      expect(marked("omfp-search-current")).toEqual(["plan"]);
      expect(inside('[data-testid="plain-text"]')).toBe(true);
      expect(marked("omfp-search")).toEqual(["Thought", "plan", "plan", "plan", "PLAN", "Thought"]);
      // Visiting the assistant's reply expands its thinking, whose occurrence comes first; Enter then visits each
      // occurrence of that message: bold prose, inline code, the code block and the last line.
      await press(input, "Enter");
      const thinking = () => screen.getAllByTestId("thinking").map((block) => block.dataset.expanded);
      expect(thinking()).toEqual(["true", "false"]);
      expect([searchStatus(), current()?.toString(), inside(".omfp-reasoning__text")]).toEqual(["2 / 3", "plan", true]);
      expect(marked("omfp-search")).toEqual(["plan", "plan", "plan", "plan", "PLAN", "Thought"]);
      const visited: (string | boolean | undefined)[][] = [];
      for (let step = 0; step < 4; step += 1) {
        await press(input, "Enter");
        visited.push([searchStatus(), current()?.toString(), inside("strong"), inside("pre"), inside("code")]);
      }
      expect(visited).toEqual([
        ["2 / 3", "plan", true, false, false],
        ["2 / 3", "plan", false, false, true],
        ["2 / 3", "plan", false, true, true],
        ["2 / 3", "PLAN", false, false, false],
      ]);
      // The next message's only occurrence is in its collapsed thinking block, which expands; then it wraps.
      await press(input, "Enter");
      expect([searchStatus(), current()?.toString(), thinking()]).toEqual(["3 / 3", "plan", ["true", "true"]]);
      await press(input, "Enter");
      expect([searchStatus(), current()?.toString()]).toEqual(["1 / 3", "plan"]);
      // Shift-Enter goes back to the last occurrence of the previous message.
      await press(input, "Enter", true);
      await press(input, "Enter", true);
      expect([searchStatus(), current()?.toString()]).toEqual(["2 / 3", "PLAN"]);
      await press(input, "Enter", true);
      expect([searchStatus(), current()?.toString(), inside("pre")]).toEqual(["2 / 3", "plan", true]);
      // Escape removes every highlight.
      await press(input, "Escape");
      expect([...highlights.registry.keys()]).toEqual([]);
    } finally {
      highlights.restore();
    }
  });

  // spec: UI-736
  test("an inline path link in Markdown is the message's text: its occurrence is highlighted and visited", async () => {
    const highlights = installHighlights();
    try {
      const test = renderThread(<TranscriptWidget />, [
        {
          kind: "history",
          session: { session_id: "s", resumed: true },
          messages: [
            { role: "user", content: "where?" },
            { role: "assistant", content: [{ type: "text", text: "Edit `src/main.rs` now." }] },
          ],
        },
      ]);
      await search((id) => test.host.commands.run(id), "MAIN.rs");
      const current = [...(highlights.registry.get("omfp-search-current") ?? [])][0];
      expect([
        searchStatus(),
        current?.toString(),
        current?.startContainer.parentElement?.closest(".omfp-path-link") != null,
      ]).toEqual(["1 / 1", "main.rs", true]);
    } finally {
      highlights.restore();
    }
  });

  // spec: UI-736, UI-981
  test("in a drawn diagram the search highlights the labels, never the text the SVG does not show", async () => {
    const highlights = installHighlights();
    try {
      const test = renderThread(<TranscriptWidget />, [
        {
          kind: "history",
          session: { session_id: "s", resumed: true },
          messages: [
            { role: "user", content: "draw it" },
            { role: "assistant", content: [{ type: "text", text: "```mermaid\ngraph TD\n  plan --> ship\n```" }] },
          ],
        },
      ]);
      await waitFor(() => expect(screen.getByTestId("mermaid-diagram").dataset.state).toBe("drawn"));
      // The fake titles the SVG with the source's first line, as Mermaid does an `accTitle`.
      expect(screen.getByTestId("mermaid-diagram").querySelector("svg title")?.textContent).toBe("graph TD");
      await search((id) => test.host.commands.run(id), "graph");
      const marked = ["omfp-search-current", "omfp-search"].flatMap((name) => [
        ...(highlights.registry.get(name) ?? []),
      ]);
      expect(marked.map((range) => [range.toString(), range.startContainer.parentElement?.tagName])).toEqual([
        ["graph", "text"],
      ]);
    } finally {
      highlights.restore();
    }
  });

  // spec: UI-736
  test("a new query starts at its first occurrence, expanding the thinking it matches, even in the same message", async () => {
    const highlights = installHighlights();
    try {
      const test = renderThread(<TranscriptWidget />, [
        {
          kind: "history",
          session: { session_id: "s", resumed: true },
          messages: [
            {
              role: "assistant",
              content: [
                { type: "thinking", thinking: "hidden gamma" },
                { type: "text", text: "alpha alpha alpha beta beta" },
              ],
            },
          ],
        },
      ]);
      const input = await search((id) => test.host.commands.run(id), "alpha");
      await press(input, "Enter");
      await press(input, "Enter");
      const current = () => [...(highlights.registry.get("omfp-search-current") ?? [])][0];
      expect([current()?.toString(), current()?.startOffset]).toEqual(["alpha", 12]);
      const retype = async (query: string) =>
        act(async () => {
          fireEvent.change(input, { target: { value: query } });
        });
      await retype("beta");
      expect([current()?.toString(), current()?.startOffset]).toEqual(["beta", 18]);
      expect(screen.getByTestId("thinking").dataset.expanded).toBe("false");
      await retype("gamma");
      expect([screen.getByTestId("thinking").dataset.expanded, current()?.toString(), searchStatus()]).toEqual([
        "true",
        "gamma",
        "1 / 1",
      ]);
    } finally {
      highlights.restore();
    }
  });

  // spec: UI-736
  test("visiting an occurrence in an off-screen column of a wide table scrolls the table sideways to it", async () => {
    const highlights = installHighlights();
    const saved = Object.getOwnPropertyDescriptor(Range.prototype, "getBoundingClientRect");
    let table: HTMLElement | null = null;
    // The occurrence sits 500 px into the table's content, which shows 300 px.
    Object.defineProperty(Range.prototype, "getBoundingClientRect", {
      configurable: true,
      value: () => new DOMRect(500 - (table?.scrollLeft ?? 0), 10, 40, 16),
    });
    try {
      const test = renderThread(<TranscriptWidget />, [
        {
          kind: "history",
          session: { session_id: "s", resumed: true },
          messages: [
            {
              role: "assistant",
              content: [{ type: "text", text: "| a | b |\n| --- | --- |\n| x | far target |" }],
            },
          ],
        },
      ]);
      table = document.querySelector<HTMLElement>(".omfp-markdown__table");
      if (table !== null) {
        Object.defineProperty(table, "scrollWidth", { configurable: true, value: 1000 });
        Object.defineProperty(table, "clientWidth", { configurable: true, value: 300 });
        Object.defineProperty(table, "getBoundingClientRect", {
          configurable: true,
          value: () => new DOMRect(0, 0, 300, 100),
        });
      }
      await search((id) => test.host.commands.run(id), "target");
      // Centred: 500 - (300 - 40) / 2.
      expect([searchStatus(), table?.scrollLeft]).toEqual(["1 / 1", 370]);
    } finally {
      if (saved === undefined) {
        Reflect.deleteProperty(Range.prototype, "getBoundingClientRect");
      } else {
        Object.defineProperty(Range.prototype, "getBoundingClientRect", saved);
      }
      highlights.restore();
    }
  });

  // spec: UI-736
  test("without custom highlights, boxes are cut to what a wide table's scroller shows", async () => {
    const saved = Object.getOwnPropertyDescriptor(Range.prototype, "getClientRects");
    let lineLeft = 500;
    Object.defineProperty(Range.prototype, "getClientRects", {
      configurable: true,
      value: () => [new DOMRect(lineLeft, 10, 40, 16)],
    });
    try {
      const test = renderThread(<TranscriptWidget />, [
        {
          kind: "history",
          session: { session_id: "s", resumed: true },
          messages: [
            {
              role: "assistant",
              content: [{ type: "text", text: "| a | b |\n| --- | --- |\n| x | far target |" }],
            },
          ],
        },
      ]);
      const table = document.querySelector<HTMLElement>(".omfp-markdown__table");
      if (table !== null) {
        table.style.overflowX = "auto";
        Object.defineProperty(table, "getBoundingClientRect", {
          configurable: true,
          value: () => new DOMRect(0, 0, 300, 100),
        });
      }
      await search((id) => test.host.commands.run(id), "target");
      const widths = () =>
        Array.from(screen.getByTestId("search-marks").children, (box) => (box as HTMLElement).style.width);
      // Scrolled out of the table: no box over the gutter.
      expect(widths()).toEqual([]);
      // Half in view: the box stops at the table's edge.
      lineLeft = 280;
      await act(async () => {
        if (table !== null) fireEvent.scroll(table);
      });
      expect(widths()).toEqual(["20px"]);
    } finally {
      if (saved === undefined) {
        Reflect.deleteProperty(Range.prototype, "getClientRects");
      } else {
        Object.defineProperty(Range.prototype, "getClientRects", saved);
      }
    }
  });

  // spec: UI-736
  test("without custom highlights, an overlay marks each occurrence and the current one, gone on Escape", async () => {
    const saved = Object.getOwnPropertyDescriptor(Range.prototype, "getClientRects");
    // happy-dom lays nothing out: each range covers one line.
    let lineTop = 20;
    Object.defineProperty(Range.prototype, "getClientRects", {
      configurable: true,
      value: () => [new DOMRect(10, lineTop, 30, 16)],
    });
    try {
      const test = renderThread(<TranscriptWidget />, [PLANS]);
      const input = await search((id) => test.host.commands.run(id), "PLAN");
      const boxes = () =>
        Array.from(screen.getByTestId("search-marks").children, (box) => box.getAttribute("data-current"));
      expect(boxes().filter((current) => current === "true").length).toBe(1);
      expect(boxes().length).toBe(7);
      const box = screen.getByTestId("search-marks").firstElementChild;
      expect([box?.getAttribute("style")?.includes("top: 20px"), box?.className]).toEqual([
        true,
        "omfp-transcript__mark",
      ]);
      await press(input, "Enter");
      expect(boxes().length).toBe(7);
      // Content scrolling inside the list (a wide table) moves the text: the boxes follow.
      lineTop = 5;
      const [markdown] = screen.getAllByTestId("markdown");
      await act(async () => {
        if (markdown !== undefined) fireEvent.scroll(markdown);
      });
      expect(screen.getByTestId("search-marks").firstElementChild?.getAttribute("style")?.includes("top: 5px")).toBe(
        true,
      );
      await press(input, "Escape");
      expect(screen.queryByTestId("search-marks")).toBeNull();
    } finally {
      if (saved === undefined) {
        Reflect.deleteProperty(Range.prototype, "getClientRects");
      } else {
        Object.defineProperty(Range.prototype, "getClientRects", saved);
      }
    }
  });

  // spec: UI-040, UI-094
  test("a text reply renders the user's text and the assistant's Markdown", () => {
    renderThread(<TranscriptWidget />, fixtureEvents("text_reply"));
    const messages = screen.getAllByTestId("message");
    expect(messages.map((message) => message.dataset.role)).toEqual(["user", "assistant"]);
    const [user, assistant] = messages;
    expect(user && within(user).getByTestId("plain-text").textContent).not.toBe("");
    const markdown = assistant && within(assistant).getByTestId("markdown");
    expect(markdown?.classList.contains("omfp-prose")).toBe(true);
    expect(markdown?.textContent).not.toBe("");
  });

  // spec: UI-572
  test("an image of the assistant's Markdown naming a file loads from the workspace's raw-file URL", () => {
    const markdown = [
      "![relative](out/map.png)",
      "![absolute](/home/u/ws/out/map%20v2.png?x=1)",
      "![remote](https://example.com/r.png)",
      "![protocol relative](//cdn.example.com/x.png)",
    ].join("\n\n");
    renderThread(<TranscriptWidget />, [
      {
        kind: "history",
        session: { session_id: "s", resumed: true },
        messages: [
          { role: "user", content: "show the map" },
          { role: "assistant", content: [{ type: "text", text: markdown }] },
        ],
      },
    ]);
    const images = [...screen.getByTestId("markdown").querySelectorAll("img")];
    expect(images.map((image) => [image.getAttribute("alt"), image.getAttribute("src")])).toEqual([
      ["relative", "/files/test/01W/out/map.png"],
      ["absolute", "/files/test/01W//home/u/ws/out/map%20v2.png"],
      ["remote", "https://example.com/r.png"],
      ["protocol relative", "//cdn.example.com/x.png"],
    ]);
  });

  // spec: UI-040, UI-042, UI-147
  test("streaming deltas update the reply in place while it is marked streaming", () => {
    const events = fixtureEvents("text_reply");
    const start = events.findIndex(isEvent("message_update", "text_delta"));
    const { client, flush } = renderThread(<TranscriptWidget />, events.slice(0, start + 1));
    const streaming = () => screen.getAllByTestId("message").find((message) => message.dataset.streaming === "true");
    const first = streaming()?.textContent ?? "";
    expect(streaming()?.getAttribute("aria-busy")).toBe("true");
    const end = events.findIndex(isEvent("message_update", "text_end"));
    client.threadEvents(THREAD, ...events.slice(start + 1, end));
    flush();
    expect((streaming()?.textContent ?? "").length).toBeGreaterThan(first.length);
    client.threadEvents(THREAD, ...events.slice(end));
    flush();
    expect(streaming()).toBeUndefined();
  });

  // spec: UI-147, UI-191
  test("a streaming reply's Markdown is rendered in chunks that stay in place as it grows; the finished one whole", () => {
    const update = (assistantMessageEvent: JsonObject): ThreadEvent =>
      ({ kind: "pi", event: { type: "message_update", assistantMessageEvent } }) as ThreadEvent;
    const { client, flush } = renderThread(<TranscriptWidget />, [
      { kind: "pi", event: { type: "message_start", message: { role: "assistant", content: [] } } } as ThreadEvent,
      update({ type: "text_start", contentIndex: 0, block: { type: "text", text: "" } }),
      update({ type: "text_delta", contentIndex: 0, delta: "First paragraph.\n\nSecond" }),
    ]);
    const chunks = () => [...screen.getByTestId("markdown").querySelectorAll(":scope > .omfp-markdown")];
    const [first, second] = chunks();
    expect([first?.textContent, second?.textContent]).toEqual(["First paragraph.", "Second"]);
    // The streaming text is the reply's last block: the caret trails its last character.
    expect(screen.getByTestId("markdown").classList.contains("omfp-caret-trail")).toBe(true);
    client.threadEvents(THREAD, update({ type: "text_delta", contentIndex: 0, delta: " half." }));
    flush();
    expect(chunks()[0]).toBe(first);
    expect(chunks()[1]?.textContent).toBe("Second half.");
    const text = "First paragraph.\n\nSecond half.";
    client.threadEvents(THREAD, update({ type: "text_end", contentIndex: 0, content: text }), {
      kind: "pi",
      event: { type: "message_end", message: { role: "assistant", content: [{ type: "text", text }] } },
    } as ThreadEvent);
    flush();
    const markdown = screen.getByTestId("markdown");
    expect([markdown.classList.contains("omfp-markdown"), markdown.querySelectorAll("p").length]).toEqual([true, 2]);
  });

  // spec: UI-041, UI-171, UI-694
  test("settled thinking is collapsed until expanded", async () => {
    const thinking: ThreadEvent = {
      kind: "history",
      session: { session_id: "s", resumed: true },
      messages: [{ role: "assistant", content: [{ type: "thinking", thinking: "A **secret** plan" }] }],
    };
    renderThread(<TranscriptWidget />, [thinking]);
    const block = screen.getByTestId("thinking");
    expect(block.dataset.expanded).toBe("false");
    expect(within(block).queryByText("secret")).toBeNull();
    const head = within(block).getByTestId("thinking-head");
    expect([head.textContent, head.getAttribute("aria-expanded")]).toEqual(["Thought", "false"]);
    await userEvent.click(head);
    expect(block.dataset.expanded).toBe("true");
    expect([head.textContent, head.getAttribute("aria-expanded")]).toEqual(["Thought", "true"]);
    expect(within(block).getByText("secret", { selector: "strong" }).closest("[hidden]")).toBeNull();
  });

  // spec: UI-694
  test("thinking titles follow completed sections live, then settle on the first without closing the body", async () => {
    const update = (assistantMessageEvent: JsonObject): ThreadEvent =>
      ({ kind: "pi", event: { type: "message_update", assistantMessageEvent } }) as ThreadEvent;
    const { client, flush } = renderThread(<TranscriptWidget />, [
      {
        kind: "pi",
        event: { type: "message_start", message: { role: "assistant", content: [], timestamp: 5 } },
      } as ThreadEvent,
      update({ type: "thinking_start", contentIndex: 0, block: { type: "thinking", thinking: "" } }),
      update({ type: "thinking_delta", contentIndex: 0, delta: "**Checking logs" }),
    ]);
    const live = screen.getByTestId("thinking");
    expect([live.dataset.live, live.dataset.expanded]).toEqual(["true", "false"]);
    const liveHead = within(live).getByTestId("thinking-head");
    expect(liveHead.textContent).toBe("Thinking…");
    const append = (delta: string) => {
      client.threadEvents(THREAD, update({ type: "thinking_delta", contentIndex: 0, delta }));
      flush();
    };
    const detail = "**\n\nLook at `stderr`.\n\n**Inspecting tests";
    append(detail);
    expect(liveHead.textContent).toBe("Checking logs");
    expect(within(live).queryByText("stderr")).toBeNull();
    append("**");
    expect(liveHead.textContent).toBe("Inspecting tests");
    await userEvent.click(liveHead);
    expect(within(live).getByText("stderr", { selector: "code" }).textContent).toBe("stderr");
    const thinking = `**Checking logs${detail}**`;
    client.threadEvents(THREAD, update({ type: "thinking_end", contentIndex: 0, content: thinking }), {
      kind: "pi",
      event: {
        type: "message_end",
        message: { role: "assistant", content: [{ type: "thinking", thinking }], timestamp: 5 },
      },
    } as ThreadEvent);
    flush();
    const settled = screen.getByTestId("thinking");
    expect([settled.dataset.live, settled.dataset.expanded]).toEqual([undefined, "true"]);
    const settledHead = within(settled).getByTestId("thinking-head");
    expect([settledHead.textContent, settledHead.getAttribute("aria-expanded")]).toEqual(["Checking logs", "true"]);
    expect([...settled.querySelectorAll("strong")].map((section) => section.textContent)).toEqual([
      "Checking logs",
      "Inspecting tests",
    ]);
    await userEvent.click(settledHead);
    expect([settledHead.textContent, settledHead.getAttribute("aria-expanded")]).toEqual(["Checking logs", "false"]);
    expect(within(settled).queryByText("Inspecting tests")).toBeNull();
  });

  // spec: UI-050
  test("a tool without a specialized card renders through the fallback card, arguments and result on demand", async () => {
    const call: ThreadEvent = {
      kind: "history",
      session: { session_id: "s", resumed: true },
      messages: [
        { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "eval", arguments: { code: "1 + 1" } }] },
        { role: "toolResult", toolCallId: "c1", toolName: "eval", content: [{ type: "text", text: "2" }] },
      ],
    };
    renderThread(<TranscriptWidget />, [call]);
    const card = screen.getByTestId("tool-card");
    expect([card.dataset.tool, card.dataset.view, card.dataset.status]).toEqual(["eval", "generic", "succeeded"]);
    expect(within(card).getByTestId("tool-summary").textContent).toBe("code: 1 + 1");
    expect(within(card).queryByTestId("tool-result")).toBeNull();
    await userEvent.click(within(card).getByTestId("toggle"));
    expect(within(card).getByTestId("tool-args").textContent).toContain('"code"');
    expect(within(card).getByTestId("tool-result").textContent).toBe("2");
  });

  // spec: UI-050, UI-052
  test("a failed tool is distinct and expanded", () => {
    const failed: ThreadEvent = {
      kind: "history",
      session: { session_id: "s", resumed: true },
      messages: [
        { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "read", arguments: { path: "x" } }] },
        { role: "toolResult", toolCallId: "c1", isError: true, content: [{ type: "text", text: "ENOENT" }] },
      ],
    };
    renderThread(<TranscriptWidget />, [failed]);
    const card = screen.getByTestId("tool-card");
    expect(card.dataset.status).toBe("failed");
    expect(card.querySelector(".omfp-tool")?.getAttribute("data-status")).toBe("failed");
    expect(within(card).getByTestId("tool-error").textContent).toBe("ENOENT");
  });

  // spec: UI-470, UI-471
  test("a turn of several tool calls shows one Assistant name line; a steer starts the next turn", () => {
    const call = (id: string) => ({
      role: "assistant" as const,
      content: [
        { type: "thinking" as const, thinking: "next step" },
        { type: "toolCall" as const, id, name: "eval", arguments: { code: id } },
      ],
    });
    const result = (id: string) => ({
      role: "toolResult" as const,
      toolCallId: id,
      toolName: "eval",
      content: [{ type: "text" as const, text: "ok" }],
    });
    renderThread(<TranscriptWidget />, [
      {
        kind: "history",
        session: { session_id: "s", resumed: true },
        messages: [
          { role: "user", content: "plot it" },
          ...["c1", "c2", "c3", "c4"].flatMap((id) => [call(id), result(id)]),
          { role: "assistant", content: [{ type: "text", text: "Plotted." }] },
          { role: "user", steering: true, content: "bigger" },
          { role: "assistant", content: [{ type: "text", text: "Bigger." }] },
        ],
      },
    ]);
    const assistant = screen.getAllByTestId("message").filter((message) => message.dataset.role === "assistant");
    expect(assistant.map((message) => message.dataset.continues)).toEqual([
      "false",
      "true",
      "true",
      "true",
      "true",
      "false",
    ]);
    // One name line, in one article, per turn: the turn's later messages follow under it.
    expect(assistant.map((message) => message.querySelectorAll(".omfp-msg__name").length)).toEqual([1, 0, 0, 0, 0, 1]);
    expect(assistant.map((message) => message.tagName)).toEqual(["ARTICLE", "DIV", "DIV", "DIV", "DIV", "ARTICLE"]);
    expect(screen.getAllByTestId("thinking").length).toBe(4);
    expect(screen.getAllByTestId("tool-card").length).toBe(4);
  });

  // spec: UI-043
  test("notices are inline rows; unknown kinds expand to their JSON", async () => {
    const events: ThreadEvent[] = [
      ...fixtureEvents("text_reply"),
      { kind: "unknown", raw: { type: "irc_card", from: "advisor" } },
    ];
    renderThread(<TranscriptWidget />, events);
    const notice = screen.getAllByTestId("notice").find((row) => row.dataset.kind === "unknown");
    expect(notice).toBeDefined();
    if (notice !== undefined) {
      const json = within(notice).getByTestId("notice-json");
      expect(json.closest("[hidden]")).not.toBeNull();
      await userEvent.click(within(notice).getByTestId("toggle"));
      expect(json.closest("[hidden]")).toBeNull();
      expect(json.textContent).toContain('"irc_card"');
    }
  });

  // spec: UI-345, UI-347
  test("a command's output is a monospace card; an opened URL has Open, Copy and the loopback note", async () => {
    const url = "https://auth.example.com/authorize?state=s1";
    const events: ThreadEvent[] = [
      ...fixtureEvents("text_reply"),
      { kind: "command_output", text: "Workspace roots:\n  /w/app" },
      {
        kind: "command_output",
        text: `━━━ OAuth Authorization Required ━━━\nOpening your browser to authorize. If it did not open:\n${url}`,
      },
    ];
    const opened: unknown[][] = [];
    const copied: string[] = [];
    const open = window.open;
    window.open = (...args: unknown[]) => {
      opened.push(args);
      return null;
    };
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: async (text: string) => void copied.push(text) },
    });
    try {
      renderThread(<TranscriptWidget />, events);
      const cards = screen.getAllByTestId("command-output");
      expect(cards.map((card) => [card.dataset.kind, within(card).getByTestId("command-output-text").tagName])).toEqual(
        [
          ["command", "PRE"],
          ["command", "PRE"],
        ],
      );
      const [dirs, oauth] = cards;
      expect(dirs && within(dirs).getByTestId("command-output-text").textContent).toBe("Workspace roots:\n  /w/app");
      expect(dirs && within(dirs).queryByTestId("opened-url")).toBeNull();
      expect(dirs && within(dirs).queryByTestId("loopback-note")).toBeNull();
      if (oauth === undefined) {
        throw new Error("no OAuth card");
      }
      expect(
        within(oauth)
          .getAllByTestId("opened-url")
          .map((row) => row.dataset.url),
      ).toEqual([url]);
      expect(within(oauth).getByTestId("loopback-note").textContent).toContain("loopback address");
      // Its sign-in does not return to a loopback address: nothing to paste.
      expect(within(oauth).getByTestId("loopback-note").textContent).toContain("finish the last step");
      await userEvent.click(within(oauth).getByRole("button", { name: `Open ${url} in this browser` }));
      expect(opened).toEqual([[url, "_blank", "noopener"]]);
      await userEvent.click(within(oauth).getByRole("button", { name: `Copy ${url}` }));
      expect(copied).toEqual([url]);
    } finally {
      window.open = open;
      Reflect.deleteProperty(navigator, "clipboard");
    }
  });

  // spec: UI-347
  test("a URL whose sign-in returns to a loopback address tells where its address goes", () => {
    const url =
      "https://auth.example.com/authorize?state=s1&redirect_uri=" +
      encodeURIComponent("http://localhost:1455/callback");
    const events: ThreadEvent[] = [
      ...fixtureEvents("text_reply"),
      { kind: "command_output", text: `Opening your browser to authorize. If it did not open:\n${url}` },
    ];
    renderThread(<TranscriptWidget />, events);
    const card = screen.getByTestId("command-output");
    expect(within(card).getByTestId("loopback-note").textContent).toContain("Paste its address where pi asks for it");
  });

  // spec: UI-043
  test("hidden records are collapsed system rows; a record with nothing to summarize has no disclosure", async () => {
    const startup: ThreadEvent[] = [
      {
        kind: "history",
        session: { session_id: "s", resumed: true },
        messages: [
          {
            role: "custom",
            customType: "xdev-mount-notice",
            content:
              "<system-notice>\nxd:// device inventory changed.\n- xd://ast_edit — Structural edits\n</system-notice>",
            display: false,
            timestamp: 1,
          },
          { role: "custom", customType: "marker", content: "", display: true, timestamp: 2 },
        ],
      },
    ];
    renderThread(<TranscriptWidget />, startup);
    const rows = screen.getAllByTestId("system-record");
    expect(rows.map((row) => within(row).getByTestId("system-summary").textContent)).toEqual([
      "xd:// device inventory changed.",
    ]);
    const [inventory] = rows;
    if (inventory === undefined) {
      throw new Error("a system row expected");
    }
    expect(screen.queryAllByTestId("notice").length).toBe(0);
    const full = within(inventory).getByTestId("system-text");
    expect(full.closest("[hidden]")).not.toBeNull();
    await userEvent.click(within(inventory).getByTestId("toggle"));
    expect(full.closest("[hidden]")).toBeNull();
    expect(full.textContent).toBe("xd:// device inventory changed.\n- xd://ast_edit — Structural edits");
    const [record, ...others] = screen.getAllByTestId("message");
    expect([record?.dataset.role, others.length]).toEqual(["record", 0]);
    expect(record && within(record).queryByTestId("toggle")).toBeNull();
  });

  // spec: UI-042
  test("a long transcript keeps only the items around the viewport in the DOM", () => {
    renderThread(<TranscriptWidget />, longHistory(500));
    const rendered = screen.getAllByTestId("transcript-item").length;
    expect(rendered).toBeGreaterThan(0);
    expect(rendered).toBeLessThan(30);
  });

  // spec: UI-042
  test("only the user unpins: wheel up, scroll-up keys and moving the view up, not layout scrolls; the bottom pins again", () => {
    renderThread(<TranscriptWidget />, longHistory(50));
    const element = transcript();
    expect(element.dataset.pinned).toBe("true");
    scrollTo(element, 1000, 5000);
    expect(element.dataset.pinned).toBe("true");
    fireEvent.wheel(element, { deltaY: -100 });
    expect(element.dataset.pinned).toBe("false");
    scrollTo(element, 3000, 5000);
    scrollTo(element, 4400, 5000);
    expect(element.dataset.pinned).toBe("true");
    fireEvent.keyDown(element, { key: "ArrowUp" });
    expect(element.dataset.pinned).toBe("false");
    scrollTo(element, 3000, 5000);
    scrollTo(element, 4400, 5000);
    expect(element.dataset.pinned).toBe("true");
    // A move up with no input event (WebKitGTK's scrollbar), however small: unpinned.
    scrollTo(element, 4390, 5000);
    expect(element.dataset.pinned).toBe("false");
  });

  // spec: UI-042, UI-283
  test("Ctrl with the wheel up over a pinned transcript, the page's zoom, leaves it pinned and following", () => {
    const { client, flush } = renderThread(<TranscriptWidget />, longHistory(50));
    const element = transcript();
    scrollTo(element, 4400, 5000);
    expect(element.dataset.pinned).toBe("true");
    const item = screen.getAllByTestId("transcript-item").at(-1);
    if (item === undefined) throw new Error("no transcript item");
    // The window's zoom listener (UI-283) prevents the scroll after the transcript's handler: nothing scrolled.
    const zoom = new WheelEvent("wheel", { deltaY: -120, cancelable: true, bubbles: true });
    // happy-dom's WheelEvent takes no modifier keys from its init.
    Object.defineProperty(zoom, "ctrlKey", { value: true });
    fireEvent(item, zoom);
    expect(element.dataset.pinned).toBe("true");
    // Streamed content is still followed to its new bottom.
    Object.defineProperty(element, "scrollHeight", { configurable: true, value: 5100 });
    client.thread(THREAD, longHistory(51));
    flush();
    expect([element.scrollTop, element.dataset.pinned]).toEqual([5100, "true"]);
    // Without Ctrl the wheel up still unpins.
    fireEvent.wheel(item, { deltaY: -120 });
    expect(element.dataset.pinned).toBe("false");
  });

  // spec: UI-042
  test("a move up its scroll event has not reported yet unpins at the next render instead of being followed", () => {
    const { client, flush } = renderThread(<TranscriptWidget />, longHistory(50));
    const element = transcript();
    scrollTo(element, 4400, 5000);
    expect(element.dataset.pinned).toBe("true");
    // WebKitGTK moved the view 5 px up from the end (4400: a smooth scroll's first frame) and sends the scroll event
    // at the next frame; a streamed delta renders first.
    element.scrollTop = 4395;
    client.thread(THREAD, longHistory(51));
    flush();
    expect([element.scrollTop, element.dataset.pinned]).toEqual([4395, "false"]);
    fireEvent.scroll(element);
    expect([element.scrollTop, element.dataset.pinned]).toEqual([4395, "false"]);
  });

  // spec: UI-042
  test("slow 1 px upward scrolls without wheel unpin instead of snapping back to the bottom", () => {
    const restore = pagedLayout(() => 100);
    try {
      const { client, flush } = renderThread(<TranscriptWidget />, longHistory(50));
      const element = transcript();
      fireEvent.scroll(element);
      const bottom = element.scrollTop;
      expect(element.dataset.pinned).toBe("true");
      element.scrollTop = bottom - 1;
      fireEvent.scroll(element);
      element.scrollTop = bottom - 2;
      fireEvent.scroll(element);
      expect([element.scrollTop, element.dataset.pinned]).toEqual([bottom - 2, "false"]);
      client.thread(THREAD, longHistory(51));
      flush();
      expect([element.scrollTop, element.dataset.pinned]).toEqual([bottom - 2, "false"]);
    } finally {
      restore();
    }
  });

  // spec: UI-042
  test("dragging a touch down on the transcript unpins at once so streaming never pulls it back", () => {
    const restore = pagedLayout(() => 100);
    try {
      const { client, flush } = renderThread(<TranscriptWidget />, longHistory(50));
      const element = transcript();
      fireEvent.scroll(element);
      const bottom = element.scrollTop;
      expect(element.dataset.pinned).toBe("true");
      const row = within(element).getAllByTestId("transcript-item")[0] ?? element;
      fireEvent.touchStart(row, { touches: [{ clientY: 300 }] });
      fireEvent.touchMove(row, { touches: [{ clientY: 312 }] });
      expect(element.dataset.pinned).toBe("false");
      client.thread(THREAD, longHistory(51));
      flush();
      expect([element.scrollTop, element.dataset.pinned]).toEqual([bottom, "false"]);
      fireEvent.touchEnd(row);
    } finally {
      restore();
    }
  });

  // spec: UI-042
  test("stale async follow echoes stay pinned and re-sync to the bottom, while explicit user input still unpins", () => {
    const restore = pagedLayout(() => 100);
    try {
      const clock = new ManualClock(0);
      const { client, flush } = renderThread(withRail(<TranscriptWidget />), longHistory(40), clock);
      const element = transcript();
      const firstBottom = element.scrollTop;
      expect([element.dataset.pinned, firstBottom > 1000]).toEqual(["true", true]);

      // Thread grows and follow writes a new bottom before the earlier follow's async scroll event arrives.
      clock.advance(30);
      client.thread(THREAD, longHistory(55));
      flush();
      const secondBottom = element.scrollTop;
      expect(secondBottom).toBeGreaterThan(firstBottom + 500);

      // Stale iOS UIScrollView scroll event delivers the earlier bottom offset: must NOT unpin or strand the view.
      clock.advance(25);
      element.scrollTop = firstBottom;
      fireEvent.scroll(element);
      expect([element.dataset.pinned, element.scrollTop, screen.getByTestId("probe-rail").dataset.last]).toEqual([
        "true",
        secondBottom,
        "app",
      ]);

      // Even if a follow tick runs while the browser holds an earlier recorded follow offset, stay pinned and re-sync.
      clock.advance(20);
      client.thread(THREAD, longHistory(60));
      flush();
      const thirdBottom = element.scrollTop;
      clock.advance(10);
      element.scrollTop = secondBottom;
      client.thread(THREAD, longHistory(61));
      flush();
      expect([element.dataset.pinned, element.scrollTop >= thirdBottom]).toEqual(["true", true]);

      // Once the user starts a touch, scrolling to that earlier offset unpins immediately.
      const row = within(element).getAllByTestId("transcript-item")[0] ?? element;
      fireEvent.touchStart(row, { touches: [{ clientY: 300 }] });
      element.scrollTop = secondBottom;
      fireEvent.scroll(element);
      expect(element.dataset.pinned).toBe("false");
      fireEvent.touchEnd(row);
    } finally {
      restore();
    }
  });

  // spec: UI-042
  test("touching a streaming transcript pauses follow until release; near-bottom upward drag resists thumb-lift wobble", () => {
    const restore = pagedLayout(() => 100);
    try {
      const clock = new ManualClock(0);
      const { client, flush } = renderThread(<TranscriptWidget />, longHistory(50), clock);
      const element = transcript();
      fireEvent.scroll(element);
      const startBottom = element.scrollTop;
      expect(element.dataset.pinned).toBe("true");
      const row = within(element).getAllByTestId("transcript-item")[0] ?? element;

      // Holding a finger on a streaming chat does not jump text out from under the thumb; lifting resumes following.
      fireEvent.touchStart(row, { touches: [{ clientY: 300 }] });
      client.thread(THREAD, longHistory(52));
      flush();
      expect([element.scrollTop, element.dataset.pinned]).toEqual([startBottom, "true"]);
      fireEvent.touchEnd(row);
      const resumedBottom = element.scrollTop;
      expect(resumedBottom).toBeGreaterThan(startBottom);

      // Dragging up 24 px from bottom (within 32 px pin threshold) + 4 px thumb-lift wobble stays unpinned.
      clock.advance(50);
      fireEvent.touchStart(row, { touches: [{ clientY: 300 }] });
      fireEvent.touchMove(row, { touches: [{ clientY: 324 }] });
      element.scrollTop = resumedBottom - 24;
      fireEvent.scroll(element);
      expect(element.dataset.pinned).toBe("false");
      fireEvent.touchMove(row, { touches: [{ clientY: 320 }] });
      element.scrollTop = resumedBottom - 20;
      fireEvent.scroll(element);
      expect(element.dataset.pinned).toBe("false");
      fireEvent.touchEnd(row);
      // Trailing wobble 20 ms after lift still stays unpinned.
      clock.advance(20);
      element.scrollTop = resumedBottom - 16;
      fireEvent.scroll(element);
      expect(element.dataset.pinned).toBe("false");
      // Incoming reply leaves the reading position intact.
      client.thread(THREAD, longHistory(54));
      flush();
      expect([element.scrollTop, element.dataset.pinned]).toEqual([resumedBottom - 16, "false"]);
    } finally {
      restore();
    }
  });

  // spec: UI-042
  test("1 px upward scroll steps while content is actively growing still accumulate and unpin", () => {
    const restore = pagedLayout(() => 100);
    try {
      const { client, flush } = renderThread(<TranscriptWidget />, longHistory(50));
      const element = transcript();
      fireEvent.scroll(element);
      const bottom = element.scrollTop;
      expect(element.dataset.pinned).toBe("true");
      // First 1 px step up while a new message grows the transcript.
      element.scrollTop = bottom - 1;
      client.thread(THREAD, longHistory(51));
      flush();
      expect(element.scrollTop).toBe(bottom - 1);
      fireEvent.scroll(element);
      // Second 1 px step up crosses the 1 px threshold and unpins instead of snapping to bottom.
      element.scrollTop = bottom - 2;
      fireEvent.scroll(element);
      expect([element.scrollTop, element.dataset.pinned]).toEqual([bottom - 2, "false"]);
    } finally {
      restore();
    }
  });

  // spec: UI-042, UI-191
  test("unpinned scrolling does not publish per-frame pin updates, yet switching threads restores the last position", () => {
    const restore = pagedLayout(() => 100);
    try {
      const { client, flush, host } = renderThread(<TranscriptWidget />, longHistory(50));
      const element = transcript();
      fireEvent.wheel(element, { deltaY: -120 });
      element.scrollTop = 2000;
      fireEvent.scroll(element);
      expect(element.dataset.pinned).toBe("false");

      let updates = 0;
      const unsub = host.window.subscribe(pinKey(THREAD), () => {
        updates += 1;
      });
      for (const top of [650, 600, 550, 500, 450, 400]) {
        element.scrollTop = top;
        fireEvent.scroll(element);
      }
      expect(updates).toBe(0);
      unsub();

      // Switch away and back: unmount persisted the latest unpinned scrollTop (400).
      act(() => host.window.set(SELECTED_THREAD, "02T"));
      client.thread("02T", longHistory(3));
      flush();
      act(() => host.window.set(SELECTED_THREAD, THREAD));
      client.thread(THREAD, longHistory(50));
      flush();
      expect([transcript().scrollTop, transcript().dataset.pinned]).toEqual([400, "false"]);
    } finally {
      restore();
    }
  });

  // spec: UI-042
  test("measuring a taller row above while unpinned near the bottom grows list height before scrolling so it never clamps", () => {
    const restoreResize = installResizeObserver();
    let heights = (index: number) => (index < 25 ? 100 : 100);
    const restore = pagedLayout((index) => heights(index));
    try {
      renderThread(<TranscriptWidget />, longHistory(30));
      const element = transcript();
      fireEvent.scroll(element);
      const bottom = element.scrollTop;
      // Scroll up slightly near the bottom so row 22 sits just above the viewport top.
      fireEvent.wheel(element, { deltaY: -120 });
      element.scrollTop = bottom - 20;
      fireEvent.scroll(element);
      expect(element.dataset.pinned).toBe("false");
      const targetRow = element.querySelector<HTMLElement>('[data-index="20"]');
      if (targetRow === null) throw new Error("expected row 20 in overscan above viewport");
      const topBefore = element.scrollTop;
      // Row 20 grows by 500 px (e.g. unmeasured tall turn or expanded card above): scrollTop must advance by the full
      // 500 px immediately rather than clamping to the old scrollHeight (bottom).
      heights = (index) => (index === 20 ? 600 : 100);
      act(() => resize(targetRow, 800, 600));
      expect(element.scrollTop).toBe(topBefore + 500);
      expect(element.dataset.pinned).toBe("false");
    } finally {
      restore();
      restoreResize();
    }
  });

  // spec: UI-042
  test("shrinking content clamping an unpinned transcript to the end keeps it unpinned when new content arrives", () => {
    const { client, flush } = renderThread(<TranscriptWidget />, longHistory(50));
    const element = transcript();
    scrollTo(element, 4400, 5000);
    fireEvent.wheel(element, { deltaY: -120 });
    scrollTo(element, 4250, 5000);
    expect(element.dataset.pinned).toBe("false");
    // A live tool card collapses or folds below the viewport, clamping scrollTop to the shorter end.
    scrollTo(element, 4100, 4700);
    expect(element.dataset.pinned).toBe("false");
    // The next message arrives: the view stays where the user was instead of jumping to the bottom.
    Object.defineProperty(element, "scrollHeight", { configurable: true, value: 5300 });
    client.thread(THREAD, longHistory(51));
    flush();
    expect([element.scrollTop, element.dataset.pinned]).toEqual([4100, "false"]);
  });

  // spec: UI-042
  test("switching threads keeps only actually measured row sizes so unmeasured history stays uncached", () => {
    const { client, flush, host } = renderThread(<TranscriptWidget />, longHistory(50));
    // Switch away and back without having scrolled through the earlier rows.
    act(() => host.window.set(SELECTED_THREAD, "02T"));
    client.thread("02T", longHistory(3));
    flush();
    const saved = host.window.entries("chat/measurements/").find(([name]) => name.endsWith(THREAD))?.[1];
    expect(Array.isArray(saved)).toBe(true);
    expect((saved as readonly unknown[]).length).toBeLessThan(30);
  });

  // spec: UI-2174
  test("hiding the chat of a long thread read far above its end leaves the rows their heights", () => {
    const restore = installResizeObserver();
    try {
      const { client, flush, host } = renderThread(<TranscriptWidget />, longHistory(600));
      fireEvent.wheel(transcript(), { deltaY: -120 });
      scrollTo(transcript(), 2000, 60_000);
      // To another thread and back: the transcript rests where it was read, hundreds of rows above its end.
      act(() => host.window.set(SELECTED_THREAD, "02T"));
      client.thread("02T", longHistory(3));
      flush();
      act(() => host.window.set(SELECTED_THREAD, THREAD));
      client.thread(THREAD, longHistory(600));
      flush();
      const element = transcript();
      expect(element.dataset.pinned).toBe("false");
      const rows = () => screen.getAllByTestId("transcript-item");
      const laidOut = () => ({
        rows: rows().map((row) => row.dataset.index),
        height: element.querySelector<HTMLElement>(".omfp-transcript__list")?.style.height,
      });
      const before = laidOut();
      // `display: none` on the chat: the browser reports every rendered row 0 px tall before it reports the
      // transcript's own height, and a row mounted in between has no height either.
      const layOut = hiddenRows();
      try {
        for (const row of rows()) {
          resize(row, 0);
        }
        expect(laidOut()).toEqual(before);
      } finally {
        layOut();
      }
    } finally {
      restore();
    }
  });

  // spec: UI-2174
  test("rows mounted while their chat is hidden are not measured: one window of them, none taken as 0 px tall", () => {
    const layOut = hiddenRows();
    try {
      renderThread(<TranscriptWidget />, longHistory(600));
      const rendered = screen.getAllByTestId("transcript-item").length;
      expect(rendered).toBeGreaterThan(0);
      expect(rendered).toBeLessThan(30);
    } finally {
      layOut();
    }
  });

  // spec: UI-2174
  test("a row laid out with no height is that tall: only a row without a layout box keeps a height it had", () => {
    const restore = fakeLayout(0);
    try {
      renderThread(<TranscriptWidget />, longHistory(3));
      expect(screen.getAllByTestId("transcript-item")).toHaveLength(3);
      expect(transcript().querySelector<HTMLElement>(".omfp-transcript__list")?.style.height).toBe("0px");
    } finally {
      restore();
    }
  });

  // spec: UI-042
  test("folding a row above an unpinned viewport keeps the visible message anchored at the same screen offset", () => {
    const restore = pagedLayout(() => 100);
    try {
      const bareCall = (id: string) => ({
        role: "assistant" as const,
        content: [{ type: "toolCall" as const, id, name: "antigravity.read" }],
      });
      const bareResult = (id: string) => ({
        role: "toolResult" as const,
        toolCallId: id,
        toolName: "antigravity.read",
        content: [{ type: "text" as const, text: "completed" }],
        isError: false,
      });
      const initial: ThreadEvent[] = [
        {
          kind: "history",
          session: { session_id: "s", resumed: true },
          messages: [
            ...Array.from({ length: 8 }, (_, index) => ({ role: "user" as const, content: `early ${index}` })),
            bareCall("c1"),
            bareResult("c1"),
            bareCall("c2"), // still running -> its own row until its result arrives
            ...Array.from({ length: 12 }, (_, index) => ({ role: "user" as const, content: `later ${index}` })),
          ],
        },
      ];
      const { client, flush } = renderThread(<TranscriptWidget />, initial);
      const element = transcript();
      // Scroll up to look at `later 2` (below the two bare native calls).
      fireEvent.wheel(element, { deltaY: -120 });
      element.scrollTop = 1200;
      fireEvent.scroll(element);
      expect(element.dataset.pinned).toBe("false");
      const targetBefore = screen.getByText("later 2").closest<HTMLElement>("[data-testid=transcript-item]");
      if (targetBefore === null) throw new Error("expected later 2 to be rendered");
      const key = targetBefore.dataset.key;
      const topBefore = targetBefore.getBoundingClientRect().top;
      // Now c2 finishes and folds into c1's activity strip, removing a row above `later 2`.
      client.thread(THREAD, [...initial, { kind: "pi", event: { type: "message_end", message: bareResult("c2") } }]);
      flush();
      const targetAfter = element.querySelector<HTMLElement>(`[data-key="${key}"]`);
      if (targetAfter === null) throw new Error("expected later 2 to stay rendered");
      expect(targetAfter.getBoundingClientRect().top).toBe(topBefore);
      expect(element.dataset.pinned).toBe("false");
    } finally {
      restore();
    }
  });

  // spec: UI-1866
  test("a view at its end stays there when a phone's keyboard takes a part of its height; one scrolled up stays put", () => {
    const restore = installResizeObserver();
    try {
      renderThread(<TranscriptWidget />, longHistory(50));
      const element = transcript();
      scrollTo(element, 4400, 5000);
      Object.defineProperty(element, "clientHeight", { configurable: true, value: 139 });
      resize(element, 402);
      expect([element.scrollTop, element.dataset.pinned]).toEqual([5000, "true"]);
      fireEvent.wheel(element, { deltaY: -120 });
      scrollTo(element, 2000, 5000);
      resize(element, 402);
      expect([element.scrollTop, element.dataset.pinned]).toEqual([2000, "false"]);
    } finally {
      restore();
    }
  });

  // spec: UI-044
  test("scrolled up far from the end, a jump button shows; tiny offsets and the pinned bottom hide it", () => {
    renderThread(<TranscriptWidget />, longHistory(50));
    const element = transcript();
    const shown = () => screen.queryByTestId("jump-to-bottom") !== null;
    scrollTo(element, 4400, 5000);
    expect(shown()).toBe(false);
    // A small move up unpins (UI-042) but stays within the threshold: no button.
    scrollTo(element, 4380, 5000);
    expect(element.dataset.pinned).toBe("false");
    expect(shown()).toBe(false);
    scrollTo(element, 2000, 5000);
    expect(shown()).toBe(true);
    expect(screen.getByRole("button", { name: "Jump to the latest message" }).dataset.testid).toBe("jump-to-bottom");
    // Scrolling back down to the bottom pins again and hides it.
    scrollTo(element, 4400, 5000);
    expect(element.dataset.pinned).toBe("true");
    expect(shown()).toBe(false);
  });

  // spec: UI-044
  test("the jump button is reachable from the keyboard: Enter on it jumps to the end", async () => {
    renderThread(<TranscriptWidget />, longHistory(50));
    const element = transcript();
    fireEvent.keyDown(element, { key: "ArrowUp" });
    scrollTo(element, 1000, 5000);
    screen.getByTestId("jump-to-bottom").focus();
    await userEvent.keyboard("{Enter}");
    expect([element.scrollTop, element.dataset.pinned]).toEqual([5000, "true"]);
  });

  // spec: UI-042
  test("switching threads and back returns to where the user had scrolled up to", () => {
    const { client, flush, host } = renderThread(<TranscriptWidget />, longHistory(50));
    fireEvent.wheel(transcript(), { deltaY: -100 });
    scrollTo(transcript(), 400, 5000);
    act(() => host.window.set(SELECTED_THREAD, "02T"));
    client.thread("02T", longHistory(3));
    flush();
    expect(transcript().dataset.threadId).toBe("02T");
    act(() => host.window.set(SELECTED_THREAD, THREAD));
    client.thread(THREAD, longHistory(50));
    flush();
    expect(transcript().scrollTop).toBe(400);
    expect(transcript().dataset.pinned).toBe("false");
  });

  // spec: UI-042, UI-095
  test("the transcript scrolls itself on PageUp/PageDown/Home/End", () => {
    renderThread(<TranscriptWidget />, longHistory(50));
    const element = transcript();
    scrollTo(element, 4400, 5000);
    // happy-dom does not clamp: pinned, the transcript set it to the full height.
    const bottom = element.scrollTop;
    fireEvent.keyDown(element, { key: "PageUp" });
    expect(element.scrollTop).toBe(bottom - 568);
    expect(element.dataset.pinned).toBe("false");
    fireEvent.keyDown(element, { key: "PageDown" });
    expect(element.scrollTop).toBe(4400);
    // The browser reports the scroll; back at the bottom, the view is pinned again.
    fireEvent.scroll(element);
    expect(element.dataset.pinned).toBe("true");
    fireEvent.keyDown(element, { key: "Home" });
    expect(element.scrollTop).toBe(0);
    expect(element.dataset.pinned).toBe("false");
    fireEvent.keyDown(element, { key: "End" });
    expect(element.scrollTop).toBeGreaterThanOrEqual(4400);
    expect(element.dataset.pinned).toBe("true");
  });

  // spec: UI-476, UI-474
  test("an image's dialog never scrolls the transcript and stays open once its row leaves the rendered window", async () => {
    const [history] = longHistory(50);
    if (history?.kind !== "history") throw new Error("no history");
    const image = { type: "image" as const, data: "iVBORw0KGgo=", mimeType: "image/png" };
    const messages = [...history.messages.slice(0, -1), { role: "user" as const, content: [image] }];
    renderThread(<TranscriptWidget />, [{ ...history, messages }]);
    const element = transcript();
    scrollTo(element, 4400, 5000);
    const bottom = element.scrollTop;
    await userEvent.click(screen.getByTestId("message-image-open"));
    const viewport = within(screen.getByTestId("message-image-dialog")).getByTestId("image-viewport");
    // Keys and the wheel in the viewer are the viewer's, though React bubbles them through the row.
    fireEvent.keyDown(viewport, { key: "Home" });
    fireEvent.wheel(viewport, { deltaY: -100, ctrlKey: true });
    expect([element.scrollTop, element.dataset.pinned]).toEqual([bottom, "true"]);
    // The row with the image leaves the rendered window: the dialog stays.
    scrollTo(element, 0, 5000);
    expect(screen.queryAllByTestId("message-image-open").length).toBe(0);
    expect(screen.queryAllByTestId("message-image-dialog").length).toBe(1);
    // Closing it gives the focus to the transcript, the image that opened it being gone.
    await userEvent.keyboard("{Escape}");
    expect(screen.queryAllByTestId("message-image-dialog").length).toBe(0);
    expect(document.activeElement?.getAttribute("data-testid")).toBe("transcript");
  });

  // spec: UI-095
  test("transcript-scope nav commands move between messages", () => {
    const { host } = renderThread(<TranscriptWidget />, longHistory(5));
    const element = transcript();
    act(() => element.focus());
    const scopes = scopesAt(document.activeElement);
    expect(scopes).toEqual(["transcript"]);
    const run = (id: string) => act(() => void host.commands.run(id, [], scopesAt(document.activeElement)));
    const current = () => document.activeElement?.getAttribute("data-index");
    run("nav.prev");
    expect(current()).toBe("4");
    run("nav.prev");
    expect(current()).toBe("3");
    expect(element.dataset.pinned).toBe("false");
    run("nav.top");
    expect(current()).toBe("0");
    run("nav.next");
    expect(current()).toBe("1");
    run("nav.bottom");
    expect(current()).toBe("4");
    expect(element.dataset.pinned).toBe("true");
  });

  // spec: UI-750, UI-370
  test("day separators label the days of an old thread inside their messages' items", () => {
    // Monday 16 November 2026, 09:00 local time.
    setSystemTime(new Date(2026, 10, 16, 9));
    try {
      const at = (month: number, day: number, hour: number, year = 2026) =>
        new Date(year, month - 1, day, hour).getTime();
      const { host } = renderThread(<TranscriptWidget />, [
        {
          kind: "history",
          session: { session_id: "s", resumed: true },
          messages: [
            { role: "user", content: "last year", timestamp: at(11, 12, 10, 2025) },
            { role: "user", content: "no time" },
            { role: "user", content: "yesterday morning", timestamp: at(11, 15, 8) },
            { role: "user", content: "yesterday night", timestamp: at(11, 15, 23) },
            { role: "user", content: "today", timestamp: at(11, 16, 8) },
          ],
        },
      ]);
      const separators = screen.getAllByRole("separator");
      expect(separators.map((separator) => separator.textContent)).toEqual([
        new Intl.DateTimeFormat(undefined, {
          weekday: "short",
          day: "numeric",
          month: "short",
          year: "numeric",
        }).format(new Date(2025, 10, 12)),
        "Yesterday",
        "Today",
      ]);
      expect(separators.map((separator) => separator.getAttribute("aria-label"))).toEqual(
        separators.map((separator) => separator.textContent),
      );
      expect(separators.map((separator) => separator.querySelector("time")?.getAttribute("datetime"))).toEqual([
        "2025-11-12",
        "2026-11-15",
        "2026-11-16",
      ]);
      expect(separators.some((separator) => separator.hasAttribute("tabindex"))).toBe(false);
      // Each separator sits in its message's item: the items are the five messages, `j`/`k` step through them.
      const rows = screen.getAllByTestId("transcript-item");
      expect(rows.length).toBe(5);
      expect(rows.map((row) => row.querySelector('[role="separator"]') !== null)).toEqual([
        true,
        false,
        true,
        false,
        true,
      ]);
      act(() => transcript().focus());
      const run = (id: string) => act(() => void host.commands.run(id, [], scopesAt(document.activeElement)));
      run("nav.prev");
      expect(document.activeElement?.getAttribute("data-index")).toBe("4");
      run("nav.prev");
      expect(document.activeElement?.getAttribute("data-index")).toBe("3");
    } finally {
      setSystemTime();
    }
  });

  // spec: UI-750
  test("a thread written today shows no day separator", () => {
    const now = Date.now();
    renderThread(<TranscriptWidget />, [
      {
        kind: "history",
        session: { session_id: "s", resumed: true },
        messages: [
          { role: "user", content: "hello", timestamp: now },
          { role: "assistant", content: [{ type: "text", text: "hi" }], timestamp: now },
        ],
      },
    ]);
    expect(screen.queryAllByRole("separator").length).toBe(0);
  });

  /** The transcript with `count` messages laid out by {@link pagedLayout}, focused, and its commands and keys. */
  function paged(count: number, heights: (index: number) => number) {
    const restore = pagedLayout(heights);
    const { host } = renderThread(<TranscriptWidget />, longHistory(count));
    const element = transcript();
    act(() => element.focus());
    // Each command, then the scroll event the browser sends after it moved the view.
    const run = (id: string) => {
      act(() => void host.commands.run(id, [], scopesAt(document.activeElement)));
      act(() => void fireEvent.scroll(element));
    };
    const press = (key: string) => {
      fireEvent.keyDown(document.activeElement ?? element, { key });
      act(() => void fireEvent.scroll(element));
    };
    const state = () => [document.activeElement?.getAttribute("data-index"), element.scrollTop];
    return { element, run, press, state, restore };
  }

  // spec: UI-370
  test("j/k page through a message taller than the viewport before moving on; Up shows the previous one's end", () => {
    // A 600 px viewport; message 2 is 1500 px tall, the others 100.
    const { element, run, state, restore } = paged(5, (index) => (index === 2 ? 1500 : 100));
    try {
      run("nav.top");
      run("nav.next");
      expect(state()).toEqual(["1", 0]);
      // The long message's top is in view: focused without scrolling.
      run("nav.next");
      expect(state()).toEqual(["2", 0]);
      // Steps of 40 % of the viewport, the focus kept; the last step stops 16 px past its end.
      const steps = [];
      for (let press = 0; press < 5; press++) {
        run("nav.next");
        steps.push(state());
      }
      const end = LIST_TOP + 1700 - 600 + 16;
      expect(steps).toEqual([
        ["2", 240],
        ["2", 480],
        ["2", 720],
        ["2", 960],
        ["2", end],
      ]);
      // Its end shows: the next press moves on, as for any message that fits.
      run("nav.next");
      expect(state()).toEqual(["3", 1200]);
      expect(element.dataset.pinned).toBe("false");
      // Up: message 3 shows whole, so the focus moves up at once, to the long message whose end shows.
      run("nav.prev");
      expect(state()).toEqual(["2", 1200]);
      run("nav.prev");
      expect(state()).toEqual(["2", 960]);
      // Paging up until its top shows 16 px below the viewport's top, then on to message 1, scrolled into view.
      const up = [];
      for (let press = 0; press < 4; press++) {
        run("nav.prev");
        up.push(state()[1]);
      }
      expect(up).toEqual([720, 480, 240, LIST_TOP + 200 - 16]);
      run("nav.prev");
      expect(state()).toEqual(["1", 100]);
    } finally {
      restore();
    }
  });

  // spec: UI-370
  test("moving up from a message whose top is at the viewport's top shows the previous long message's end", () => {
    const { run, state, restore } = paged(10, (index) => (index === 1 ? 1500 : 100));
    try {
      run("nav.top");
      run("nav.next");
      // Page down through message 1 to its end and move on to message 2, then put its top at the viewport's top.
      for (let press = 0; press < 6; press++) {
        run("nav.next");
      }
      expect(state()[0]).toBe("2");
      const top = LIST_TOP + 1600;
      act(() => {
        transcript().scrollTop = top;
        fireEvent.scroll(transcript());
      });
      // Message 1 ends at the viewport's top: Up scrolls it up to show its last 600 px.
      run("nav.prev");
      expect(state()).toEqual(["1", top - 600]);
    } finally {
      restore();
    }
  });

  // spec: UI-370
  test("messages that fit move one by one as before", () => {
    const { run, state, restore } = paged(20, () => 100);
    try {
      run("nav.top");
      expect(state()).toEqual(["0", 0]);
      for (let press = 0; press < 6; press++) {
        run("nav.next");
      }
      // Message 6 ends below the viewport: scrolled into view at the bottom, as `scrollToIndex` aligns it.
      expect(state()).toEqual(["6", 100]);
      run("nav.prev");
      expect(state()).toEqual(["5", 100]);
    } finally {
      restore();
    }
  });

  // spec: UI-371
  test("Ctrl-d/Ctrl-u and PageDown/PageUp scroll and keep the focus until its message leaves the view", () => {
    const { element, run, press, state, restore } = paged(20, () => 100);
    try {
      run("nav.top");
      // Half a page down: message 0 left the view, so the focus goes to the message at its top.
      run("nav.halfDown");
      expect(state()).toEqual(["2", 300]);
      run("nav.halfDown");
      expect(state()).toEqual(["5", 600]);
      // Up again: message 5 still shows, the focus stays.
      run("nav.halfUp");
      expect(state()).toEqual(["5", 300]);
      expect(element.dataset.pinned).toBe("false");
      press("PageUp");
      expect(state()).toEqual(["5", 0]);
      press("PageDown");
      expect(state()).toEqual(["5", 568]);
      press("PageDown");
      expect(state()).toEqual(["11", 1136]);
    } finally {
      restore();
    }
  });

  // spec: UI-092
  test("the agent starting and finishing is announced", () => {
    const events = fixtureEvents("text_reply");
    const busyAt = events.findIndex(isEvent("agent_start"));
    const { client, flush, host } = renderThread(<TranscriptWidget />, events.slice(0, busyAt));
    client.threadEvents(THREAD, ...events.slice(busyAt, busyAt + 1));
    flush();
    expect(host.announcer.getSnapshot().message).toBe("Agent working");
    client.threadEvents(THREAD, ...events.slice(busyAt + 1));
    flush();
    expect(host.announcer.getSnapshot().message).toBe("Agent finished");
  });

  // spec: UI-2200, UI-158
  test("the loading bar appears only while the selected thread awaits its snapshot", () => {
    const { host, client, flush } = renderWithHost(<TranscriptWidget />);
    expect(screen.getByTestId("no-thread")).toBeDefined();
    expect(screen.queryByRole("progressbar")).toBeNull();
    client.connected();
    act(() => host.window.set(SELECTED_THREAD, THREAD));
    expect(screen.getByTestId("thread-loading").dataset.threadId).toBe(THREAD);
    const bar = screen.getByRole("progressbar", { name: "Loading the thread…" });
    expect(bar.hasAttribute("aria-valuenow")).toBe(false);
    client.thread(THREAD, longHistory(1));
    flush();
    expect(transcript().dataset.threadId).toBe(THREAD);
    expect(screen.queryByRole("progressbar")).toBeNull();
  });

  // spec: UI-335
  test("switching back to a recently shown thread renders its transcript at once, without a new subscribe", () => {
    const { client, flush, host } = renderThread(<TranscriptWidget />, longHistory(3));
    act(() => host.window.set(SELECTED_THREAD, "01U"));
    client.thread("01U", longHistory(1));
    flush();
    expect(screen.getAllByTestId("message").length).toBe(1);

    act(() => host.window.set(SELECTED_THREAD, THREAD));
    expect(transcript().dataset.threadId).toBe(THREAD);
    expect(screen.getAllByTestId("message").length).toBe(3);
    expect(client.subscribed.filter((topic) => topic === `thread/${THREAD}`).length).toBe(1);
  });
});

/** Match the native journal. Live execution frames may also supply a command or output. */
function activityHistory(): ThreadEvent {
  const calls = [
    ["read", 1],
    ["execute", 1000],
    ["edit", 1001],
    ["read", 0],
    ["other", 60_001],
    ["read", undefined],
    ["execute", 10_800_000],
  ] as const;
  return {
    kind: "history",
    session: { session_id: "original", resumed: true },
    messages: calls.flatMap(([kind, duration], index) => {
      const id = `a${index}`;
      const name = `antigravity.${kind}`;
      return [
        {
          role: "assistant" as const,
          content: [{ type: "toolCall" as const, id, name }],
          stopReason: "toolUse" as const,
          timestamp: 1000,
        },
        {
          role: "toolResult" as const,
          toolName: name,
          toolCallId: id,
          isError: false,
          content: [{ type: "text" as const, text: "completed" }],
          ...(duration === undefined ? {} : { timestamp: 1000 + duration }),
        },
      ];
    }),
  };
}

// spec: UI-1989, UI-1990, UI-1991
test("one mark per status-only call, whole-second widths, stable colors and no tool cards after reopening", () => {
  const open = () => {
    renderThread(<TranscriptWidget />, [activityHistory()]);
    expect(screen.queryAllByTestId("tool-card")).toHaveLength(0);
    const strip = screen.getByRole("listbox", { name: "7 completed tools" });
    const marks = within(strip).getAllByRole("option");
    expect(marks.map((mark) => mark.style.getPropertyValue("--omfp-activity-seconds"))).toEqual([
      "1",
      "1",
      "2",
      "1",
      "61",
      "1",
      "10800",
    ]);
    expect(marks.map((mark) => mark.childElementCount)).toEqual([0, 0, 0, 0, 0, 0, 0]);
    return marks.map((mark) => mark.dataset.ink);
  };
  const inks = open();
  expect(inks).toEqual(["7", "6", "4", "7", "2", "7", "6"]);
  expect(new Set(inks.slice(0, 3)).size).toBe(3);
  expect(inks[0]).toBe(inks[3]);
  expect(inks[1]).toBe(inks[6]);
  cleanup();
  expect(open()).toEqual(inks);
});

// spec: UI-1990
test("stable colors separate common Codex and Claude tools, even when adjacent calls have unrelated IDs", () => {
  const names = [
    "codex.commandExecution",
    "codex.fileChange",
    "codex.omfp_catalog",
    "codex.omfp_call",
    "claude.Read",
    "claude.Edit",
    "claude.Bash",
  ];
  renderThread(<TranscriptWidget />, [
    {
      kind: "history",
      session: { session_id: "same-tools", resumed: true },
      messages: names.flatMap((name, i) => {
        const id = String(91 - i);
        return [
          {
            role: "assistant" as const,
            stopReason: "toolUse" as const,
            content: [{ type: "toolCall" as const, id, name }],
          },
          {
            role: "toolResult" as const,
            toolName: name,
            toolCallId: id,
            isError: false,
            content: [{ type: "text" as const, text: "completed" }],
          },
        ];
      }),
    },
  ]);
  expect(screen.getAllByRole("option").map((mark) => mark.dataset.ink)).toEqual(["4", "3", "2", "0", "7", "6", "5"]);
});

// spec: UI-1990, UI-1991, UI-1782
test("inspect the tiny marks by hover, one keyboard stop and touch without adding rows", async () => {
  renderThread(<TranscriptWidget />, [activityHistory()]);
  const strip = screen.getByRole("listbox", { name: "7 completed tools" });
  const [first, second, , , , unknown] = within(strip).getAllByRole("option");
  if (!first || !second || !unknown) throw new Error("Missing completed tool marks");
  expect(strip.tabIndex).toBe(0);
  expect(first.tabIndex).toBe(-1);
  expect(first.getAttribute("aria-label")).toContain("antigravity.read");
  expect(screen.queryByRole("tooltip")).toBeNull();
  await userEvent.hover(first);
  expect(screen.getByRole("tooltip").textContent).toContain("1 ms");
  await userEvent.hover(second);
  expect(screen.getByRole("tooltip").textContent).toContain("antigravity.execute");
  await userEvent.unhover(second);
  expect(screen.queryByRole("tooltip")).toBeNull();
  act(() => strip.focus());
  fireEvent.keyDown(strip, { key: "Home" });
  expect(strip.getAttribute("aria-activedescendant")).toBe(first.id);
  fireEvent.keyDown(strip, { key: "ArrowRight" });
  expect(strip.getAttribute("aria-activedescendant")).toBe(second.id);
  expect(screen.getByRole("tooltip").textContent).toContain("2 of 7");
  fireEvent.keyDown(strip, { key: "End" });
  fireEvent.keyDown(strip, { key: "ArrowLeft" });
  expect(screen.getByRole("tooltip").textContent).toContain("Duration unavailable");
  fireEvent.keyDown(strip, { key: "Escape" });
  expect(screen.queryByRole("tooltip")).toBeNull();
  fireEvent.pointerDown(unknown, { pointerType: "touch" });
  expect(screen.getByRole("tooltip").textContent).toContain("6 of 7");
  act(() => strip.blur());
  expect(screen.queryByRole("tooltip")).toBeNull();
  expect(screen.queryAllByTestId("tool-card")).toHaveLength(0);
});

// spec: UI-1991
test("a tap beside the marks names the nearest one, and a finger moved along the strip names them in turn", () => {
  renderThread(<TranscriptWidget />, [activityHistory()]);
  const strip = screen.getByRole("listbox", { name: "7 completed tools" });
  // Two lines of four and three marks, 4 px each, 2 px apart.
  for (const [i, mark] of within(strip).getAllByRole("option").entries()) {
    const line = Math.floor(i / 4);
    mark.getBoundingClientRect = () => new DOMRect((i % 4) * 4, 10 + line * 6, 4, 4);
  }
  const at = (type: "pointerDown" | "pointerMove", clientX: number, clientY: number) => {
    fireEvent[type](strip, { pointerType: "touch", clientX, clientY });
    return screen.getByRole("tooltip").textContent;
  };
  expect(at("pointerDown", 5, 0)).toContain("2 of 7");
  expect(at("pointerMove", 14, 2)).toContain("4 of 7");
  expect(at("pointerMove", 1, 30)).toContain("5 of 7");
  expect(at("pointerDown", 40, 20)).toContain("7 of 7");
});

// spec: UI-1989, UI-1990, UI-1991
test("bare failed native tools join the strip as a cross in the tool color and identify their failure", async () => {
  renderThread(<TranscriptWidget />, [
    {
      kind: "history",
      session: { session_id: "bare-failure", resumed: true },
      messages: [
        {
          role: "assistant",
          stopReason: "toolUse",
          timestamp: 1000,
          content: [{ type: "toolCall", id: "ok1", name: "antigravity.read" }],
        },
        {
          role: "toolResult",
          toolCallId: "ok1",
          toolName: "antigravity.read",
          timestamp: 1500,
          isError: false,
          content: [{ type: "text", text: "completed" }],
        },
        {
          role: "assistant",
          stopReason: "toolUse",
          timestamp: 2000,
          content: [{ type: "toolCall", id: "fail1", name: "antigravity.execute" }],
        },
        {
          role: "toolResult",
          toolCallId: "fail1",
          toolName: "antigravity.execute",
          timestamp: 17_600,
          isError: true,
          content: [{ type: "text", text: "failed" }],
        },
        {
          role: "assistant",
          stopReason: "toolUse",
          timestamp: 18_000,
          content: [{ type: "toolCall", id: "ok2", name: "antigravity.edit" }],
        },
        {
          role: "toolResult",
          toolCallId: "ok2",
          toolName: "antigravity.edit",
          timestamp: 18_200,
          isError: false,
          content: [{ type: "text", text: "completed" }],
        },
      ],
    },
  ]);
  expect(screen.queryAllByTestId("tool-card")).toHaveLength(0);
  const strip = screen.getByRole("listbox", { name: "3 tools, 1 failed" });
  const marks = within(strip).getAllByRole("option");
  expect(
    marks.map((m) => [m.dataset.outcome, m.dataset.ink, m.style.getPropertyValue("--omfp-activity-seconds")]),
  ).toEqual([
    ["completed", "7", "1"],
    ["failed", "6", "16"],
    ["completed", "4", "1"],
  ]);
  const failedMark = marks[1];
  if (!failedMark) throw new Error("Missing failed mark");
  const cross = failedMark.querySelector("svg.omfp-tool-strip__cross");
  expect(cross).not.toBeNull();
  expect(failedMark.getAttribute("aria-label")).toBe("antigravity.execute · failed · 15.6 s · 2 of 3");
  // Tapping directly on the cross SVG inside the mark still identifies that mark.
  if (cross) fireEvent.pointerDown(cross, { pointerType: "touch" });
  expect(screen.getByRole("tooltip").textContent).toBe("antigravity.execute · failed · 15.6 s · 2 of 3");
});

// spec: UI-1989, UI-052, UI-695
test("retain a live command, live output, a failure with context, and a pending native tool beside a strip", () => {
  const name = "antigravity.execute";
  const begin = (id: string): ThreadEvent => ({
    kind: "pi",
    event: {
      type: "message_end",
      message: { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id, name }] },
    },
  });
  const end = (id: string, isError = false, text?: string): ThreadEvent => ({
    kind: "pi",
    event: {
      type: "message_end",
      message: {
        role: "toolResult",
        toolCallId: id,
        toolName: name,
        isError,
        content: [{ type: "text", text: text ?? (isError ? "failed" : "completed") }],
      },
    },
  });
  renderThread(<TranscriptWidget />, [
    begin("empty"),
    end("empty"),
    begin("cmd"),
    {
      kind: "pi",
      event: { type: "tool_execution_start", toolName: name, toolCallId: "cmd", args: { command: "pwd" } },
    },
    end("cmd"),
    begin("text"),
    {
      kind: "pi",
      event: {
        type: "tool_execution_end",
        toolName: name,
        toolCallId: "text",
        isError: false,
        result: { content: [{ type: "text", text: "Additional output" }] },
      },
    },
    end("text"),
    begin("bare-failed"),
    end("bare-failed", true),
    begin("failed-info"),
    end("failed-info", true, "permission denied"),
    begin("pending"),
  ]);
  expect(screen.getAllByRole("option")).toHaveLength(2);
  expect(screen.getByRole("listbox", { name: "1 failed tool" })).toBeTruthy();
  expect(screen.getAllByTestId("tool-card").map((c) => c.dataset.call)).toEqual([
    "cmd",
    "text",
    "failed-info",
    "pending",
  ]);
  expect(screen.getByTestId("tool-result").textContent).toBe("permission denied");
});

// spec: UI-1796, UI-1782, UI-052
test("one row for five successful OMFP calls opens the original cards and never hides the next failure", async () => {
  const names = ["codex.omfp_catalog", ...Array<string>(5).fill("codex.omfp_call")];
  renderThread(<TranscriptWidget />, [
    {
      kind: "history",
      session: { session_id: "s", resumed: true },
      messages: [
        { role: "user", content: "Update my panel" },
        ...names.flatMap((name, i) => [
          {
            role: "assistant" as const,
            stopReason: "toolUse" as const,
            content: [{ type: "toolCall" as const, id: `c${i}`, name }],
          },
          {
            role: "toolResult" as const,
            toolCallId: `c${i}`,
            toolName: name,
            isError: i === 5,
            content: [{ type: "text" as const, text: i === 5 ? "Failed to confirm" : `Saved result ${i}` }],
          },
        ]),
        { role: "assistant", content: [{ type: "text", text: "Review the result." }] },
      ],
    },
  ]);
  const toggle = screen.getByTestId("omfp-calls-toggle");
  expect(toggle.textContent).toContain("5 calls");
  expect(toggle.textContent).toContain("Codex");
  expect(toggle.querySelector("[data-icon=chevron-right]")).not.toBeNull();
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(screen.getAllByTestId("tool-card")).toHaveLength(1);
  const failure = screen.getByTestId("tool-card");
  expect(failure.dataset.status).toBe("failed");
  expect(within(failure).getByTestId("tool-result").textContent).toBe("Failed to confirm");
  await userEvent.click(toggle);
  expect(toggle.querySelector("[data-icon=chevron-down]")).not.toBeNull();
  const cards = screen.getAllByTestId("tool-card");
  expect(cards.map((c) => c.dataset.call)).toEqual(["c0", "c1", "c2", "c3", "c4", "c5"]);
  const second = cards[1];
  if (!second) throw new Error("Missing first OMFP call after the catalog");
  await userEvent.click(within(second).getByTestId("toggle"));
  expect(within(second).getByTestId("tool-result").textContent).toBe("Saved result 1");
  await userEvent.click(toggle);
  expect(screen.queryByText("Saved result 1")).toBeNull();
  await userEvent.click(toggle);
  expect(screen.getByText("Saved result 1")).toBeDefined();
  expect(screen.getByText("Failed to confirm").closest("[data-testid=tool-card]")).toBe(failure);
});

describe("read groups", () => {
  /** Each rendered read group: its state, how many reads it has and the index of its transcript item. */
  const groups = () =>
    screen.getAllByTestId("read-group").map((group) => ({
      status: group.dataset.status,
      count: group.dataset.count,
      item: group.closest<HTMLElement>("[data-testid=transcript-item]")?.dataset.index,
    }));

  // spec: UI-765, UI-095
  test("one read per message in a turn is one item: its group, which j and k move over as one", () => {
    const { host } = renderThread(<TranscriptWidget />, fixtureEvents("read_tool_calls"));
    expect(screen.getAllByTestId("transcript-item").length).toBe(3);
    expect(groups()).toEqual([{ status: "failed", count: "3", item: "1" }]);
    const element = transcript();
    act(() => element.focus());
    const run = (id: string) => act(() => void host.commands.run(id, [], scopesAt(document.activeElement)));
    const current = () => document.activeElement?.getAttribute("data-index");
    run("nav.top");
    run("nav.next");
    expect(current()).toBe("1");
    run("nav.next");
    expect(current()).toBe("2");
  });

  // spec: UI-765, UI-191
  test("a read being streamed joins the group above it, which streams, instead of a row of its own", () => {
    const events = fixtureEvents("read_tool_calls");
    const second = events.findIndex(
      (event, index) => index > events.findIndex(isEvent("tool_execution_end")) && isEvent("message_update")(event),
    );
    renderThread(<TranscriptWidget />, events.slice(0, second + 2));
    expect(screen.getAllByTestId("transcript-item").length).toBe(2);
    expect(groups()).toEqual([{ status: "running", count: "2", item: "1" }]);
    const message = screen.getByTestId("read-group").closest<HTMLElement>("[data-testid=message]");
    expect(message?.dataset.streaming).toBe("true");
  });
});

/** What the transcript last told the rail slot's widget (UI-1250). */
let railView: TranscriptView | undefined;

/** A rail widget for the tests: whether the last scroll it heard was the user's, and what it is told. */
function ProbeRail(): ReactNode {
  const view = useTranscriptView();
  railView = view;
  const [last, setLast] = useState<string | undefined>(undefined);
  useEffect(() => view?.subscribe((_position, byUser) => setLast(byUser ? "user" : "app")), [view]);
  return (
    <div
      data-testid="probe-rail"
      data-last={last}
      data-current={view?.current}
      data-matches={view?.matches.join(",")}
      data-outline={view?.outline.map((entry) => `${entry.role}:${entry.row}:${entry.text}`).join("|")}
    />
  );
}

/** The window's renderer of the shell slots widgets draw, as the frame provides it, filling the rail only. */
function ProbeSlot({ slot }: ShellSlotProps): ReactNode {
  return slot === "transcriptRail" ? <ProbeRail /> : null;
}

/** The transcript with the probe in its rail slot. */
const withRail = (ui: ReactNode) => <ShellSlotScope value={ProbeSlot}>{ui}</ShellSlotScope>;

describe("rail slot", () => {
  const probe = () => screen.getByTestId("probe-rail");
  const heard = () => probe().dataset.last;

  // spec: UI-1250
  test("the transcript draws its rail slot over its right edge and tells it the outline; outside a window, nothing", () => {
    renderThread(withRail(<TranscriptWidget />), [
      {
        kind: "history",
        session: { session_id: "s", resumed: true },
        messages: [
          { role: "user", content: "first   question\nwith lines" },
          { role: "assistant", content: [{ type: "text", text: "an answer" }] },
          { role: "user", content: "second" },
        ],
      },
    ]);
    const rail = screen.getByTestId("transcript-rail");
    expect(rail.contains(probe())).toBe(true);
    expect(rail.parentElement?.classList.contains("omfp-transcript-frame")).toBe(true);
    expect(probe().dataset.outline).toBe("user:0:first question with lines|assistant:1:an answer|user:2:second");
    cleanup();
    // No frame providing the renderer: the slot stays empty.
    renderThread(<TranscriptWidget />, longHistory(3));
    expect(screen.getByTestId("transcript-rail").children.length).toBe(0);
  });

  // spec: UI-1250
  test("the strip sits over the right gutter beside the scrollbar, takes no pointer itself and lets its widget out", () => {
    const css = parseCss(readFileSync(join(import.meta.dir, "../../../src/widgets/chat/chat.css"), "utf8"));
    const rule = (selector: string) => findRule(css, ["@layer omfp-widgets"], selector).declarations;
    const strip = rule(".omfp-transcript__rail");
    expect(
      ["position", "inset-block", "inset-inline-end", "inline-size", "pointer-events"].map((name) => strip.get(name)),
    ).toEqual(["absolute", "0", "var(--omfp-scrollbar-clearance)", "var(--omfp-gutter)", "none"]);
    expect(rule(".omfp-transcript__rail > .omfp-widget").get("overflow")).toBe("visible");
    expect(rule(".omfp-transcript__rail .omfp-widget__loading").get("display")).toBe("none");
  });

  // spec: UI-1250, UI-042
  test("scrolls the user did not cause are not theirs: a sent message, the reply, clamps, a restore", () => {
    const clock = new ManualClock(0);
    const { client, flush, host } = renderThread(withRail(<TranscriptWidget />), longHistory(50), clock);
    let element = transcript();
    // Pinned: the message sent and the reply streaming in are followed, and the browser clamps the view to the end as
    // rows get measured.
    Object.defineProperty(element, "scrollHeight", { configurable: true, value: 5100 });
    client.thread(THREAD, longHistory(51));
    flush();
    fireEvent.scroll(element);
    scrollTo(element, 4400, 5000);
    expect([element.dataset.pinned, heard()]).toEqual(["true", "app"]);
    // A wheel down at the end scrolls nothing; the reply grows right after and the view follows it.
    fireEvent.wheel(element, { deltaY: 100 });
    Object.defineProperty(element, "scrollHeight", { configurable: true, value: 5200 });
    client.thread(THREAD, longHistory(52));
    flush();
    expect(element.scrollTop).toBe(5200);
    fireEvent.scroll(element);
    expect([element.dataset.pinned, heard()]).toEqual(["true", "app"]);
    clock.advance(1000);
    // The user scrolls up.
    fireEvent.wheel(element, { deltaY: -100 });
    scrollTo(element, 1200, 4800);
    expect(heard()).toBe("user");
    clock.advance(1000);
    // Scrolled up, the reply streams on below: the content grows and rows measured above move the view.
    client.thread(THREAD, longHistory(53));
    flush();
    scrollTo(element, 1260, 4900);
    expect([element.dataset.pinned, heard()]).toEqual(["false", "app"]);
    // Away and back: the view returns where the user left it.
    act(() => host.window.set(SELECTED_THREAD, "02T"));
    client.thread("02T", longHistory(3));
    flush();
    act(() => host.window.set(SELECTED_THREAD, THREAD));
    client.thread(THREAD, longHistory(53));
    flush();
    element = transcript();
    scrollTo(element, 1260, 4900);
    expect([element.dataset.pinned, heard()]).toEqual(["false", "app"]);
  });

  // spec: UI-044, UI-042, UI-1250
  test("clicking Jump to the latest message pins the transcript, focuses it and reports an app scroll", async () => {
    const { client, flush } = renderThread(withRail(<TranscriptWidget />), longHistory(50));
    const element = transcript();
    fireEvent.wheel(element, { deltaY: -100 });
    scrollTo(element, 1000, 5000);
    expect(heard()).toBe("user");

    await userEvent.click(screen.getByTestId("jump-to-bottom"));
    expect([element.scrollTop, element.dataset.pinned]).toEqual([5000, "true"]);
    expect(screen.queryByTestId("jump-to-bottom") === null).toBe(true);
    expect(document.activeElement === element).toBe(true);
    fireEvent.scroll(element);
    expect(heard()).toBe("app");

    Object.defineProperty(element, "scrollHeight", { configurable: true, value: 5100 });
    client.thread(THREAD, longHistory(51));
    flush();
    expect([element.scrollTop, element.dataset.pinned]).toEqual([5100, "true"]);
  });

  // spec: UI-1250, UI-095
  test("each of the user's ways to scroll is theirs: the wheel, keys, a command, the scrollbar, touch", () => {
    type Input = (element: HTMLElement, run: (id: string) => void) => void;
    const inputs: readonly (readonly [string, Input])[] = [
      ["wheel", (element) => fireEvent.wheel(element, { deltaY: 100 })],
      ["ArrowDown", (element) => fireEvent.keyDown(element, { key: "ArrowDown" })],
      ["Space", (element) => fireEvent.keyDown(element, { key: " " })],
      ["PageUp", (element) => fireEvent.keyDown(element, { key: "PageUp" })],
      ["nav.halfUp", (_element, run) => run("nav.halfUp")],
      ["scrollbar", (element) => fireEvent.pointerDown(element)],
      [
        "touch",
        (element) => {
          const row = within(element).getAllByTestId("transcript-item")[0] ?? element;
          fireEvent.touchStart(row);
          fireEvent.touchMove(row);
        },
      ],
    ];
    for (const [name, input] of inputs) {
      const clock = new ManualClock(0);
      const { host } = renderThread(withRail(<TranscriptWidget />), longHistory(50), clock);
      const element = transcript();
      act(() => element.focus());
      input(element, (id) => act(() => void host.commands.run(id, [], scopesAt(document.activeElement))));
      // Its scroll event comes a little later (a smooth scroll's frames).
      clock.advance(400);
      scrollTo(element, 1200, 4800);
      expect([name, heard()]).toEqual([name, "user"]);
      cleanup();
    }
  });

  // spec: UI-1250
  test("the user's input counts for half a second and a scrollbar drag while it lasts; a tap or a click on a row is no scroll", () => {
    const clock = new ManualClock(0);
    renderThread(withRail(<TranscriptWidget />), longHistory(50), clock);
    const element = transcript();
    const row = within(element).getAllByTestId("transcript-item")[0] ?? element;
    // A scroll event too late to be the wheel's.
    fireEvent.wheel(element, { deltaY: -100 });
    clock.advance(600);
    scrollTo(element, 1200, 4800);
    expect(heard()).toBe("app");
    // A tap and a click on a row, then the view moves (a card expanding).
    fireEvent.touchStart(row);
    fireEvent.touchEnd(row);
    fireEvent.pointerDown(row);
    fireEvent.pointerUp(row);
    scrollTo(element, 1300, 4900);
    expect(heard()).toBe("app");
    // A drag on the scrollbar, however long it lasts, while rows get measured.
    fireEvent.pointerDown(element);
    clock.advance(5000);
    scrollTo(element, 2000, 5000);
    expect(heard()).toBe("user");
  });

  // spec: UI-1250
  test("with no input, a move of the view alone is the user's: a scrollbar that sends the page no pointer events", () => {
    renderThread(withRail(<TranscriptWidget />), longHistory(50), new ManualClock(0));
    const element = transcript();
    scrollTo(element, 1200, 4800);
    expect(heard()).toBe("app");
    // WebKitGTK's overlay scrollbar, dragged: the view moves, the content and the view keep their sizes.
    scrollTo(element, 1000, 4800);
    expect(heard()).toBe("user");
  });

  // spec: UI-1250, UI-042, UI-095
  test("the rail reads the row at the view's top and scrolls a row there for the user: up unpins, focus on request", () => {
    // Ten rows of 100 px under a 600 px view.
    const restore = pagedLayout(() => 100);
    try {
      const clock = new ManualClock(0);
      renderThread(withRail(<TranscriptWidget />), longHistory(10), clock);
      const element = transcript();
      act(() => void fireEvent.scroll(element));
      expect(element.dataset.pinned).toBe("true");
      // Pinned at the end: 1032 px of content, the view at 432, row 4 (416..516) at its top.
      expect(railView?.topRow()).toBe(4);
      // Up to row 1: the user's scroll, unpinned, the focus left where it was.
      act(() => railView?.scrollToRow(1, false));
      act(() => void fireEvent.scroll(element));
      expect([element.scrollTop, element.dataset.pinned, heard(), railView?.topRow()]).toEqual([
        116,
        "false",
        "user",
        1,
      ]);
      expect(probe().dataset.current).toBeUndefined();
      // Down to row 3, focused as `j`/`k` would.
      clock.advance(1000);
      act(() => railView?.scrollToRow(3, true));
      act(() => void fireEvent.scroll(element));
      expect([element.scrollTop, heard(), probe().dataset.current, railView?.topRow()]).toEqual([316, "user", "3", 3]);
      expect(document.activeElement?.getAttribute("data-index")).toBe("3");
      expect(railView?.position()).toEqual({ scrollTop: 316, scrollHeight: 1032, clientHeight: 600 });
    } finally {
      restore();
    }
  });

  // spec: UI-1250, UI-730
  test("the rail hears the search's matching rows while the search is open", async () => {
    const test = renderThread(withRail(<TranscriptWidget />), [
      {
        kind: "history",
        session: { session_id: "s", resumed: true },
        messages: [
          { role: "user", content: "a plan" },
          { role: "user", content: "nothing" },
          { role: "user", content: "the plan again" },
        ],
      },
    ]);
    expect(probe().dataset.matches).toBe("");
    const input = await search((id) => test.host.commands.run(id), "plan");
    expect(probe().dataset.matches).toBe("0,2");
    await press(input, "Escape");
    expect(probe().dataset.matches).toBe("");
  });
});
