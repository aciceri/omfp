// Stored Pi roles and their reports before any child can be restored (AGT-545).
import { expect, test } from "bun:test";
import { readChild, saveReport } from "../../src/features/agents/child.ts";

const row = {
  threadId: "A".repeat(26),
  parentId: "B".repeat(26),
  toolCallId: "tool",
  key: "one",
  task: "Review",
  startedAt: 1,
  status: null,
  delivered: 0,
  userMessaged: 0,
  rootId: null,
  agent: JSON.stringify({ name: "task", tools: null, prompt: "" }),
  budget: null,
  effort: null,
  result: null,
};
const report = {
  threadId: row.threadId,
  parentToolCallId: row.toolCallId,
  id: row.key,
  key: row.key,
  agent: "task",
  status: "completed" as const,
  exitCode: 0,
  aborted: false,
  durationMs: 3,
  output: "done",
  usage: { totalTokens: 2, cost: { total: 0.01 } },
};
const completed = { ...row, status: "completed", result: JSON.stringify(report), delivered: 1 };

// spec: AGT-545
test("original rows retain null tools and missing roots, results belong to the same child and card", () => {
  expect(readChild(row)).toMatchObject({
    rootId: null,
    agent: { tools: null },
    status: null,
    result: null,
    delivered: false,
  });
  const ended = readChild(completed);
  expect(ended.result).toEqual(report);
  expect(ended.delivered).toBe(true);
  expect(Object.isFrozen(ended.result?.usage.cost)).toBe(true);
  for (const change of [
    { threadId: row.parentId },
    { parentToolCallId: "other" },
    { key: "two" },
    { status: "failed" },
    { agent: "other" },
    { aborted: true },
    { usage: { totalTokens: false } },
  ]) {
    expect(() => readChild({ ...completed, result: JSON.stringify({ ...report, ...change }) })).toThrow(/saved child/i);
  }
});

// spec: AGT-545
test("a malformed role, folder identity or result never becomes a default or reports stored contents", () => {
  for (const change of [
    { rootId: "../../private" },
    { agent: "not json" },
    { agent: "{}" },
    { delivered: 2 },
    { status: null },
    { result: null },
    { budget: -1 },
    { effort: "unbounded" },
    { result: "stored personal text" },
    { result: "[]" },
    { result: JSON.stringify({ ...report, output: false }) },
  ]) {
    let failure: unknown;
    try {
      readChild({ ...completed, ...change });
    } catch (error) {
      failure = error;
    }
    expect(failure).toMatchObject({ code: "internal" });
    expect(String(failure)).toContain("saved child");
    expect(String(failure)).not.toContain("personal text");
  }
});

// spec: AGT-545
test("even a heavily escaped report reopens as delivered with explicit omission and the original card identity", () => {
  const text = "\x01".repeat(3_000_000);
  const saved = saveReport({ ...report, output: text });
  const restored = readChild({ ...completed, result: saved.serialized });
  expect(restored.result).toEqual(saved.record);
  expect(restored.result?.output).toContain("omitted");
  expect(restored.result?.parentToolCallId).toBe(report.parentToolCallId);
  expect(saveReport({ ...report, output: "a".repeat(3_000_000) }).record.output.length).toBe(3_000_000);
});
