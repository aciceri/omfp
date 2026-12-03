/**
 * Inline notice rows (UI-043): compaction, retries and extension errors as compact rows; events the reducer could not
 * interpret as a generic row with expandable JSON. A local command's output and a URL the agent asks to open are cards
 * (UI-345, UI-347) with the URLs opened (UI-346).
 */

import type { NoticeFrame } from "@omfp/core";
import { isObject } from "../sdk/json.ts";
import { strings } from "../strings/index.ts";
import { isSkippedCompaction } from "./compaction.ts";
import { openedUrls } from "./opened-url.ts";
import { prettyJson } from "./tool.ts";

export type Level = "info" | "warning" | "error";

/** Stable kind token of a row: `command` the output of a local slash command, `open-url` an `open_url` request. */
export type NoticeKind = "compaction" | "retry" | "extension-error" | "unknown" | "command" | "open-url";

export interface NoticeRow {
  readonly kind: NoticeKind;
  readonly level: Level;
  readonly text: string;
  /** Pretty JSON of an unknown event, shown on demand. */
  readonly json: string | undefined;
  /** The URLs opened in the browser of the daemon's host or asked to open (UI-346, UI-347). */
  readonly urls: readonly string[];
}

const text = strings.chat.notice;

function row(kind: NoticeKind, level: Level, message: string): NoticeRow {
  return { kind, level, text: message, json: undefined, urls: [] };
}

/** The row of a notice. */
export function noticeRow(frame: NoticeFrame): NoticeRow {
  switch (frame.type) {
    case "compaction_start":
      return row(
        "compaction",
        "info",
        frame.data.reason === "manual" ? text.compactingManual : text.compacting(frame.data.reason),
      );
    case "compaction_end":
      return compactionEnd(frame.data.aborted, frame.data.errorMessage);
    case "auto_retry_start": {
      const { attempt, maxAttempts, delayMs, errorMessage } = frame.data;
      return row("retry", "warning", text.retrying(attempt, maxAttempts, delayMs / 1000, errorMessage));
    }
    case "auto_retry_end":
      return frame.data.success
        ? row("retry", "info", text.retrySucceeded(frame.data.attempt))
        : row("retry", "error", text.retryFailed(frame.data.attempt, frame.data.finalError ?? text.unknownError));
    case "extension_error": {
      const { extensionPath, event, error } = frame.data;
      return row("extension-error", "error", text.extensionError(extensionPath, event, error));
    }
    case "command_output":
      return { ...row("command", "info", frame.data.text), urls: openedUrls(frame) };
    case "open_url":
      return { ...row("open-url", "info", frame.data.instructions ?? text.openUrl), urls: openedUrls(frame) };
    case "unknown": {
      const kind = isObject(frame.data) ? frame.data.type : undefined;
      return {
        kind: "unknown",
        level: "info",
        text: typeof kind === "string" ? text.unrecognizedOf(kind) : text.unrecognized,
        json: prettyJson(frame.data),
        urls: [],
      };
    }
  }
}

/** pi's prefix of a failed compaction's `errorMessage`, which the row's own text says already. */
const FAILED_PREFIX = /^Compaction failed:\s*/;

/** A compaction's outcome. */
function compactionEnd(aborted: boolean, error: string | undefined): NoticeRow {
  if (error !== undefined) {
    const reason = error.replace(FAILED_PREFIX, "");
    return isSkippedCompaction(reason)
      ? row("compaction", "info", text.compactionSkipped(reason))
      : row("compaction", "error", text.compactionFailed(reason));
  }
  if (aborted) {
    return row("compaction", "warning", text.compactionAborted);
  }
  return row("compaction", "info", text.compacted);
}
