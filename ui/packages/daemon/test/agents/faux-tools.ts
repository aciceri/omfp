/**
 * A scripted model for the agent tool tests. A user prompt is a command:
 *
 * - `{"calls":[{"name":…,"args":…},…]}` (JSON): the model calls those tools in one message, then answers
 *   `results: <JSON>`, the list of `{ name, isError, text }` of their results in order; with `"broadcast": <name>`
 *   it also posts that list on the `BroadcastChannel` `<name>`, for a test that has no window to read the thread;
 * - `system prompt`: it answers `system: <the system prompt it was given>`;
 * - `tools`: it answers `tools: <JSON>`, the sorted names of the tools it was given (the system messages' `toolsAdded`
 *   less their `toolsRemoved`);
 * - anything else: it answers `you said <prompt>`.
 */

import {
  type FauxResponseFactory,
  fauxAssistantMessage,
  fauxText,
  fauxToolCall,
  type JsonObject,
  type ToolResultMessage,
  type UserMessage,
} from "@earendil-works/pi-ai";
import type { FauxScript } from "../../src/pi/faux.ts";

/** One tool call a test asks for. */
export interface ScriptedCall {
  name: string;
  args: JsonObject;
}

/** A `{"calls":…}` prompt. */
export interface Calls {
  calls: ScriptedCall[];
  broadcast?: string;
}

/** One result the model reports. */
export interface ReportedResult {
  name: string;
  isError: boolean;
  text: string;
}

const text = (message: UserMessage | ToolResultMessage): string =>
  typeof message.content === "string"
    ? message.content
    : message.content.map((block) => (block.type === "text" ? block.text : "")).join("");

const reply: FauxResponseFactory = (context) => {
  const last = context.messages.at(-1);
  if (last?.role === "toolResult") {
    // The results of the last assistant message's calls, in order.
    const from = context.messages.findLastIndex((message) => message.role === "assistant");
    const results: ReportedResult[] = context.messages
      .slice(from + 1)
      .flatMap((message) =>
        message.role === "toolResult"
          ? [{ name: message.toolName, isError: message.isError, text: text(message) }]
          : [],
      );
    const asked = context.messages.findLast((message): message is UserMessage => message.role === "user");
    const prompt = asked === undefined ? "" : text(asked);
    const { broadcast } = (prompt.startsWith("{") ? JSON.parse(prompt) : {}) as Partial<Calls>;
    if (broadcast !== undefined) {
      const channel = new BroadcastChannel(broadcast);
      channel.postMessage(results);
      channel.close();
    }
    return fauxAssistantMessage(`results: ${JSON.stringify(results)}`);
  }
  const prompt = last?.role === "user" ? text(last) : "";
  if (prompt === "system prompt") {
    // pi sends its system prompt as `system` messages whose `sections` hold the text (`content` may be empty).
    const sections = context.messages.flatMap((message) =>
      message.role === "system" ? [JSON.stringify(message)] : [],
    );
    return fauxAssistantMessage(`system: ${sections.join("\n")}`);
  }
  if (prompt === "tools") {
    const names = new Set<string>();
    for (const message of context.messages) {
      if (message.role !== "system") continue;
      for (const tool of message.toolsAdded ?? []) names.add(tool.name);
      for (const tool of message.toolsRemoved ?? []) names.delete(tool.name);
    }
    return fauxAssistantMessage(`tools: ${JSON.stringify([...names].sort())}`);
  }
  if (prompt.startsWith("{")) {
    const { calls } = JSON.parse(prompt) as Calls;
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
