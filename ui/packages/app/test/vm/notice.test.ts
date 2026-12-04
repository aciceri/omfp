import { describe, expect, test } from "bun:test";
import { noticeRow } from "../../src/vm/notice.ts";

describe("notice rows", () => {
  // spec: UI-043, UI-1075
  test("known notices are compact rows with their severity", () => {
    const retry = noticeRow({
      type: "auto_retry_start",
      data: { attempt: 2, maxAttempts: 5, delayMs: 1500, errorMessage: "overloaded" },
    });
    expect(retry).toEqual({
      kind: "retry",
      level: "warning",
      text: "Provider error, retrying in 1.5s (attempt 2/5): overloaded",
      json: undefined,
      summary: undefined,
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

  // spec: UI-1075
  test("a retry's end says how many retries it took, or the error it gave up on", () => {
    const waiting = noticeRow({
      type: "auto_retry_start",
      data: { attempt: 1, maxAttempts: 3, delayMs: 2000, errorMessage: "429 rate limit" },
    });
    expect(waiting.text).toBe("Provider error, retrying in 2s (attempt 1/3): 429 rate limit");
    const recovered = noticeRow({ type: "auto_retry_end", data: { success: true, attempt: 1 } });
    expect([recovered.level, recovered.text]).toEqual(["info", "Provider error, recovered after 1 retry"]);
    const failed = noticeRow({
      type: "auto_retry_end",
      data: { success: false, attempt: 3, finalError: "overloaded" },
    });
    expect([failed.level, failed.text]).toEqual(["error", "Provider error, gave up after 3 retries: overloaded"]);
  });

  // spec: UI-043, UI-1244
  test("a compaction under way, then done with the tokens it freed and its summary", () => {
    const manual = noticeRow({ type: "compaction_start", data: { reason: "manual" } });
    expect([manual.kind, manual.level, manual.text]).toEqual(["compaction", "info", "Compacting context…"]);
    const overflow = noticeRow({ type: "compaction_start", data: { reason: "overflow" } });
    expect(overflow.text).toBe("Context overflowed, compacting…");
    const end = (result?: { tokensBefore: number; estimatedTokensAfter?: number; summary: string }) =>
      noticeRow({
        type: "compaction_end",
        data: {
          reason: "threshold",
          aborted: false,
          willRetry: false,
          ...(result === undefined ? {} : { result: { firstKeptEntryId: "e1", ...result } }),
        },
      });
    const done = end({ tokensBefore: 182_000, estimatedTokensAfter: 21_500, summary: "## Goal\nShip it" });
    expect([done.level, done.text, done.summary]).toEqual([
      "info",
      "Context compacted (~182k → ~21.5k tokens)",
      "## Goal\nShip it",
    ]);
    expect(end({ tokensBefore: 9000, summary: " " })).toMatchObject({
      text: "Context compacted (from ~9k tokens)",
      summary: undefined,
    });
    expect(end().text).toBe("Context compacted");
    // The provider's count of the context before, when the transcript has one, is no estimate.
    const counted = noticeRow(
      {
        type: "compaction_end",
        data: {
          reason: "threshold",
          aborted: false,
          willRetry: false,
          result: { firstKeptEntryId: "e1", tokensBefore: 182_000, estimatedTokensAfter: 21_500, summary: "s" },
        },
      },
      240_000,
    );
    expect(counted.text).toBe("Context compacted (240k → ~21.5k tokens)");
  });

  // spec: UI-1245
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
      summary: undefined,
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
