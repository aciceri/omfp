/**
 * A scripted model for the approval tests: a prompt is a shell command it runs with `bash`; once the tool answered it
 * says `ran: <output>`, or `blocked: <reason>` when the call was refused.
 */

import { type FauxResponseFactory, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { FauxScript } from "../../src/pi/faux.ts";

function text(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((block) => (block.type === "text" ? String(block.text) : "")).join("");
}

const reply: FauxResponseFactory = (context) => {
  const last = context.messages.at(-1);
  if (last?.role === "toolResult") {
    return fauxAssistantMessage(`${last.isError ? "blocked" : "ran"}: ${text(last.content).trim()}`);
  }
  const command = last?.role === "user" ? text(last.content).trim() : "";
  return fauxAssistantMessage([fauxToolCall("bash", { command }, { id: `call_${crypto.randomUUID().slice(0, 8)}` })], {
    stopReason: "toolUse",
  });
};

export default { responses: Array.from({ length: 20 }, () => reply) } satisfies FauxScript;
