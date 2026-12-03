/**
 * A scripted model for the MCP thread tests: a user prompt gets a call of the fixture server's `echo` tool, its result
 * gets a final text quoting it.
 */

import { type FauxResponseFactory, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { FauxScript } from "../../src/pi/faux.ts";

const reply: FauxResponseFactory = (context) => {
  const last = context.messages.at(-1);
  if (last?.role !== "toolResult") {
    return fauxAssistantMessage([fauxToolCall("mcp__fixture__echo", { text: "hi" }, { id: "call_echo" })], {
      stopReason: "toolUse",
    });
  }
  const output = last.content.map((block) => (block.type === "text" ? block.text : "")).join("");
  return fauxAssistantMessage(`The server said ${output}.`);
};

export default { responses: Array.from({ length: 8 }, () => reply) } satisfies FauxScript;
