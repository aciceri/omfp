/**
 * The agent's own bookkeeping in the transcript (UI-043): `custom` records kept out of the model's view of the
 * transcript (`display: false`), that wrap a `<system-notice>`, or that tell the agent a background job ended
 * (`omfp_job`, the follow-up that woke it) or deliver a subagent's result (`subagent_result`, AGT-387). Each renders as one muted `system` row: its first line, expandable to the
 * whole text when there is more. The spoken conversation of an ended live session (`omfp-voice`, DMN-113) is such a
 * row too (UI-199): `Voice conversation · N turns`, expandable to its turns.
 */

import type { AgentMessage } from "@omfp/core";
import { isObject } from "../sdk/json.ts";

export interface SystemRow {
  /** The first non-blank line of the text; the record's `customType` when it has no text. */
  readonly summary: string;
  /** The whole text, `undefined` when the summary is all of it (nothing to expand). */
  readonly text: string | undefined;
}

/** The `customType` of the spoken conversation of an ended live session (DMN-113). */
const VOICE_LOG = "omfp-voice";

/** The `customType` of the message that tells the agent one of its background jobs ended (PRT-100). */
const JOB_ENDED = "omfp_job";

/** The `customType` of the message that delivers a subagent's result to the session that started it (AGT-382). */
const SUBAGENT_RESULT = "subagent_result";

/** A `<system-notice>` opening tag, with or without attributes (`<system-notice id="mcp-instructions">`). */
const SYSTEM_NOTICE_OPEN = /^<system-notice[\s>]/;
/** The wrapping tags a row leaves out: `<system-notice>`s and `<system-reminder>`s (the todo reminder, AGT-403). */
const SYSTEM_TAGS = /<\/?system-(?:notice|reminder)\b[^>]*>/g;

/** The system row of `message`, `undefined` when it is not bookkeeping. */
export function systemMessage(message: AgentMessage): SystemRow | undefined {
  if (message.role !== "custom") {
    return undefined;
  }
  const raw = contentText(message.content);
  if (message.customType === VOICE_LOG) {
    return voiceRow(raw, message.details);
  }
  const bookkeeping = message.customType === JOB_ENDED || message.customType === SUBAGENT_RESULT;
  if (message.display !== false && !bookkeeping && !SYSTEM_NOTICE_OPEN.test(raw.trimStart())) {
    return undefined;
  }
  const text = raw.replace(SYSTEM_TAGS, "").trim();
  return systemRow(text === "" && typeof message.customType === "string" ? message.customType : text);
}

function systemRow(text: string): SystemRow {
  const whole = text.trim();
  const summary = whole.split("\n", 1)[0]?.trim() ?? "";
  return { summary, text: summary === whole ? undefined : whole };
}

/** The row of a voice conversation: its first line, then its turns (without the note to the agent). */
function voiceRow(content: string, details: unknown): SystemRow {
  const summary = content.trim().split("\n", 1)[0]?.trim() ?? "";
  const turns = isObject(details) && Array.isArray(details.turns) ? details.turns : [];
  const lines = turns.flatMap((turn) =>
    isObject(turn) && typeof turn.text === "string"
      ? [`${turn.role === "user" ? "User" : "Assistant"}: ${turn.text}`]
      : [],
  );
  return { summary, text: lines.length === 0 ? undefined : [summary, ...lines].join("\n") };
}

/** A string, or the text parts of a content list one per line. */
function contentText(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (Array.isArray(content)) {
    return content.flatMap((part) => (isObject(part) && typeof part.text === "string" ? [part.text] : [])).join("\n");
  }
  return "";
}
