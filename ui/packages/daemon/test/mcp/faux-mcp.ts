/**
 * A scripted model for the MCP thread tests: a user prompt calls the fixture server's `echo`, or runs the script
 * following `Codemode: `. A tool result gets final text quoting it.
 */

import { type FauxResponseFactory, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { FauxScript } from "../../src/pi/faux.ts";

const reply: FauxResponseFactory = (context) => {
  const last = context.messages.at(-1);
  const user = context.messages.findLast((message) => message.role === "user");
  const text =
    typeof user?.content === "string"
      ? user.content
      : (user?.content.map((block) => (block.type === "text" ? block.text : "")).join("") ?? "");
  const prefix = "Codemode: ";
  if (text.startsWith(prefix)) {
    if (last !== user) return fauxAssistantMessage("Finished the script.");
    return fauxAssistantMessage(
      [fauxToolCall("codemode", { code: text.slice(prefix.length) }, { id: "call_codemode" })],
      {
        stopReason: "toolUse",
      },
    );
  }
  if (last?.role !== "toolResult") {
    return fauxAssistantMessage([fauxToolCall("mcp__fixture__echo", { text: "hi" }, { id: "call_echo" })], {
      stopReason: "toolUse",
    });
  }
  const output = last.content.map((block) => (block.type === "text" ? block.text : "")).join("");
  return fauxAssistantMessage(`The server said ${output}.`);
};

export default { responses: Array.from({ length: 8 }, () => reply) } satisfies FauxScript;
