/**
 * A scripted model for the agent tool tests. A user prompt is a command:
 *
 * - `{"calls":[{"name":…,"args":…},…]}` (JSON): the model calls those tools in one message, then answers
 *   `results: <JSON>`, the list of `{ name, isError, text }` of their results in order;
 * - `system prompt`: it answers `system: <the system prompt it was given>`;
 * - anything else: it answers `you said <prompt>`.
 */

import {
  type FauxResponseFactory,
  fauxAssistantMessage,
  fauxText,
  fauxToolCall,
  type JsonObject,
} from "@earendil-works/pi-ai";
import type { FauxScript } from "../../src/pi/faux.ts";

/** One tool call a test asks for. */
export interface ScriptedCall {
  name: string;
  args: JsonObject;
}

/** One result the model reports. */
export interface ReportedResult {
  name: string;
  isError: boolean;
  text: string;
}

const reply: FauxResponseFactory = (context) => {
  const last = context.messages.at(-1);
  if (last?.role === "toolResult") {
    // The results of the last assistant message's calls, in order.
    const from = context.messages.findLastIndex((message) => message.role === "assistant");
    const results: ReportedResult[] = context.messages.slice(from + 1).flatMap((message) =>
      message.role === "toolResult"
        ? [
            {
              name: message.toolName,
              isError: message.isError,
              text: message.content.map((block) => (block.type === "text" ? block.text : "")).join(""),
            },
          ]
        : [],
    );
    return fauxAssistantMessage(`results: ${JSON.stringify(results)}`);
  }
  const prompt =
    last?.role === "user"
      ? typeof last.content === "string"
        ? last.content
        : last.content.map((block) => (block.type === "text" ? block.text : "")).join("")
      : "";
  if (prompt === "system prompt") {
    // pi sends its system prompt as `system` messages whose `sections` hold the text (`content` may be empty).
    const sections = context.messages.flatMap((message) =>
      message.role === "system" ? [JSON.stringify(message)] : [],
    );
    return fauxAssistantMessage(`system: ${sections.join("\n")}`);
  }
  if (prompt.startsWith("{")) {
    const { calls } = JSON.parse(prompt) as { calls: ScriptedCall[] };
    return fauxAssistantMessage(
      [
        fauxText("On it."),
        ...calls.map((call, index) =>
          fauxToolCall(call.name, call.args, { id: `call_${context.messages.length}_${index}` }),
        ),
      ],
      { stopReason: "toolUse" },
    );
  }
  return fauxAssistantMessage(`you said ${prompt}`);
};

export default { responses: Array.from({ length: 64 }, () => reply) } satisfies FauxScript;
