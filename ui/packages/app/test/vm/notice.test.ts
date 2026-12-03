import { describe, expect, test } from "bun:test";
import { noticeRow } from "../../src/vm/notice.ts";

describe("notice rows", () => {
  // spec: UI-043
  test("known notices are compact rows with their severity", () => {
    const retry = noticeRow({
      type: "auto_retry_start",
      data: { attempt: 2, maxAttempts: 5, delayMs: 1500, errorMessage: "overloaded" },
    });
    expect(retry).toEqual({
      kind: "retry",
      level: "warning",
      text: "Retrying (2/5) in 1.5 s: overloaded",
      json: undefined,
      urls: [],
    });
    const compaction = noticeRow({
      type: "compaction_end",
      data: { reason: "manual", aborted: false, willRetry: false, errorMessage: "too small" },
    });
    expect([compaction.level, compaction.text]).toEqual(["error", "Compaction failed: too small"]);
    const aborted = noticeRow({
      type: "compaction_end",
      data: { reason: "overflow", aborted: true, willRetry: false },
    });
    expect([aborted.level, aborted.text]).toEqual(["warning", "Compaction aborted"]);
  });

  // spec: UI-043
  test("a compaction's start names its reason unless asked for, its end says it is done", () => {
    const manual = noticeRow({ type: "compaction_start", data: { reason: "manual" } });
    expect([manual.kind, manual.level, manual.text]).toEqual(["compaction", "info", "Compacting the context"]);
    const automatic = noticeRow({ type: "compaction_start", data: { reason: "threshold" } });
    expect(automatic.text).toBe("Compacting the context (threshold)");
    const done = noticeRow({ type: "compaction_end", data: { reason: "threshold", aborted: false, willRetry: false } });
    expect([done.level, done.text]).toEqual(["info", "Context compacted"]);
  });

  // spec: UI-911
  test("pi's refusal of a compaction with nothing to do is a skip; a failure is not prefixed twice", () => {
    const end = (errorMessage: string) =>
      noticeRow({ type: "compaction_end", data: { reason: "manual", aborted: false, willRetry: false, errorMessage } });
    const skipped = end("Compaction failed: Nothing to compact (session too small)");
    expect([skipped.level, skipped.text]).toEqual([
      "info",
      "Compaction skipped: Nothing to compact (session too small)",
    ]);
    const failed = end("Compaction failed: the model is overloaded");
    expect([failed.level, failed.text]).toEqual(["error", "Compaction failed: the model is overloaded"]);
  });

  // spec: UI-043
  test("unknown events get a generic row with their JSON", () => {
    const row = noticeRow({ type: "unknown", data: { type: "irc_card", from: "advisor" } });
    expect([row.kind, row.text]).toEqual(["unknown", "Unrecognized irc_card event"]);
    expect(row.json).toBe('{\n  "type": "irc_card",\n  "from": "advisor"\n}');
  });

  // spec: UI-345, UI-347
  test("a command's output and an open_url request are command cards with the URLs opened", () => {
    const dirs = noticeRow({ type: "command_output", data: { text: "Workspace roots:\n  /w/app" } });
    expect(dirs).toEqual({
      kind: "command",
      level: "info",
      text: "Workspace roots:\n  /w/app",
      json: undefined,
      urls: [],
    });
    const text =
      "━━━ OAuth Authorization Required ━━━\nOpening your browser to authorize. If it did not open:\nhttps://a.example/x";
    expect(noticeRow({ type: "command_output", data: { text } }).urls).toEqual(["https://a.example/x"]);
    const open = noticeRow({
      type: "open_url",
      data: { id: "1", url: "https://a.example/y", instructions: "Code: 42" },
    });
    expect([open.kind, open.text, open.urls]).toEqual(["open-url", "Code: 42", ["https://a.example/y"]]);
    expect(noticeRow({ type: "open_url", data: { id: "2", url: "https://a.example/z" } }).text).toBe(
      "The agent asks to open this page in a browser",
    );
  });
});
