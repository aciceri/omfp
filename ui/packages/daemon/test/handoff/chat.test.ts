// The chat a handoff carries (DMN-1921).
import { expect, test } from "bun:test";
import type { ThreadState } from "@omfp/core";
import { type ChatSnapshot, chatHandoff, chatRecord } from "../../src/handoff/chat.ts";

type Message = ThreadState["transcript"][number]["message"];
const chat = (messages: readonly Message[], working = false): ChatSnapshot => ({
  id: "t1",
  title: "Plan",
  working,
  entries: messages.map((message) => ({ message_id: null, message })),
});
const user = (content: string): Message => ({ role: "user", content });
const reply = (text: string): Message => ({ role: "assistant", content: [{ type: "text", text }] });

// spec: DMN-1921
test("the record keeps reasoning, tool calls, results, failures and compaction summaries", () => {
  const record = chatRecord(
    chat([
      user("look"),
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "a reason" },
          { type: "toolCall", name: "bash", arguments: { command: "ls" } },
        ],
        errorMessage: "cut off",
      },
      { role: "toolResult", toolName: "bash", isError: true, content: [{ type: "text", text: "```\nno such file" }] },
      { role: "compactionSummary", summary: "earlier work" },
    ]),
  );
  for (const part of ["look", "a reason", '"command": "ls"', "cut off", "bash (failed)", "earlier work"])
    expect(record).toContain(part);
  // The result's own fence cannot end the block around it.
  expect(record).toContain("````\n```\nno such file\n````");
});

// spec: DMN-1921
test("a short chat goes whole into the first message, after the request", () => {
  const text = chatHandoff("go on", chat([user("one"), reply("two")]), "/r.md");
  expect(text.startsWith("go on\n")).toBe(true);
  expect(text).toContain("User:\none\n\nAssistant:\ntwo");
  expect(text).toContain("/r.md");
  expect(text).toContain("Every message is below.");
});

// spec: DMN-1921
test("a long chat keeps its newest messages and tells the agent to read the record first", () => {
  const text = chatHandoff("go on", chat([user("oldest"), reply(`cut${"x".repeat(80)}`), user("newest")]), "/r.md", 60);
  expect(text).toContain("User:\nnewest");
  expect(text).not.toContain("oldest");
  expect(text).toContain("Assistant (start left out):\nx");
  expect(text).not.toContain("cut");
  expect(text).toContain("Before you start, read that file");
  const single = chatHandoff("go on", chat([user(`${"y".repeat(90)}END`)]), "/r.md", 60);
  expect(single).toContain("yEND");
  expect(single).toContain("Before you start, read that file");
});

// spec: DMN-1921
test("a chat still working, and one without messages, say so", () => {
  expect(chatRecord(chat([], true))).toContain("still working");
  expect(chatHandoff("go", chat([], true), "/r.md")).toContain("still working");
  expect(chatHandoff("go", chat([]), "/r.md")).toContain("No messages yet");
});
