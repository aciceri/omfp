/**
 * A scripted model for pi's automatic compaction and retries (AGT-434, AGT-435): `story` gets a long reply; `go on`
 * fails as a provider does when the prompt overflows the context, until the context holds a compaction's summary;
 * `flaky` fails once with a rate limit (HTTP 429), then answers. A summarization request gets `SUMMARY`.
 */

import { type FauxResponseFactory, fauxAssistantMessage, type Message } from "@earendil-works/pi-ai";
import type { FauxScript } from "../../src/pi/faux.ts";

export const SUMMARY = "Summary: the user asked for two stories.";
export const STORY = "Once upon a time. ".repeat(700);
export const AFTER_COMPACTION = "Going on after the compaction.";
export const AFTER_RETRY = "Answered after a retry.";
export const OVERFLOW_ERROR = "prompt is too long: 213462 tokens > 200000 maximum";
export const RATE_LIMIT_ERROR = "429 Too Many Requests: rate limit exceeded";

/** How many times `flaky` was asked in this host. */
let flakyCalls = 0;

function text(message: Message): string {
  const { content } = message;
  if (typeof content === "string") return content;
  return content.map((block) => (block.type === "text" ? block.text : "")).join("");
}

const reply: FauxResponseFactory = (context) => {
  const last = context.messages.at(-1);
  const prompt = last === undefined ? "" : text(last);
  // pi's summarization request: the conversation in one user message.
  if (prompt.startsWith("<conversation>")) return fauxAssistantMessage(SUMMARY);
  if (prompt === "story") return fauxAssistantMessage(STORY);
  if (prompt === "go on") {
    const compacted = context.messages.some((message) => text(message).includes(SUMMARY));
    return compacted
      ? fauxAssistantMessage(AFTER_COMPACTION)
      : fauxAssistantMessage([], { stopReason: "error", errorMessage: OVERFLOW_ERROR });
  }
  if (prompt === "flaky") {
    flakyCalls++;
    return flakyCalls === 1
      ? fauxAssistantMessage([], { stopReason: "error", errorMessage: RATE_LIMIT_ERROR })
      : fauxAssistantMessage(AFTER_RETRY);
  }
  return fauxAssistantMessage(`echo: ${prompt}`);
};

export default { responses: Array.from({ length: 32 }, () => reply) } satisfies FauxScript;
