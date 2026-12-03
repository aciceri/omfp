/**
 * A scripted model for the thread host tests: a user prompt gets some text and one `omfp_eval` call, the eval's
 * result gets a final text quoting it. Every turn answers from the transcript, so the script never runs out.
 */

import { type FauxResponseFactory, fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import type { FauxScript } from "../../src/pi/faux.ts";

export const EVAL_CALL = { code: "1 + 1", name: "sum" };

const reply: FauxResponseFactory = (context) => {
  const last = context.messages.at(-1);
  if (last?.role !== "toolResult") {
    return fauxAssistantMessage(
      [fauxText("Let me check."), fauxToolCall("omfp_eval", EVAL_CALL, { id: "call_eval" })],
      {
        stopReason: "toolUse",
      },
    );
  }
  const output = last.content.map((block) => (block.type === "text" ? block.text : "")).join("");
  return fauxAssistantMessage(`The answer is ${output}.`);
};

export default { responses: Array.from({ length: 8 }, () => reply) } satisfies FauxScript;
