/**
 * A scripted model for the end-to-end tests: the user's prompt names an eval to run through `omfp_eval` (`define`
 * defines a workspace method, `spin` loops synchronously, `spin later` loops after an await); the eval's result gets a
 * final text quoting it; any other prompt gets a plain answer.
 */

import { type FauxResponseFactory, fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import type { FauxScript } from "../../src/pi/faux.ts";

const EVALS: Record<string, { code: string; name: string }> = {
  define: { code: 'ctx.methods.define("ci.status", () => ({ ok: true }));\nreturn "defined";', name: "ci" },
  spin: { code: "for (;;) {}", name: "spin" },
  "spin later": { code: "await 0;\nfor (;;) {}", name: "later" },
};

function text(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((block) => (block.type === "text" ? String(block.text) : "")).join("");
}

const reply: FauxResponseFactory = (context) => {
  const last = context.messages.at(-1);
  if (last?.role === "toolResult") {
    return fauxAssistantMessage(`${last.isError ? "failed" : "result"}: ${text(last.content)}`);
  }
  const prompt = last?.role === "user" ? text(last.content).trim() : "";
  const call = EVALS[prompt];
  if (call === undefined) return fauxAssistantMessage(`you said ${prompt}`);
  return fauxAssistantMessage([fauxText("Running it."), fauxToolCall("omfp_eval", call, { id: `call_${call.name}` })], {
    stopReason: "toolUse",
  });
};

export default { responses: Array.from({ length: 64 }, () => reply) } satisfies FauxScript;
