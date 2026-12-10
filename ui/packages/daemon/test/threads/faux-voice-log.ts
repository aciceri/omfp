/** Faux model for voice history: one scenario holds the run in a tool while a voice log arrives. */

import { type FauxResponseFactory, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { FauxScript } from "../../src/pi/faux.ts";

const reply: FauxResponseFactory = async ({ messages }, options) => {
  const last = messages.at(-1);
  if (last?.role === "user") {
    const text = JSON.stringify(last);
    if (text.includes("Wait in tool")) {
      return fauxAssistantMessage([fauxToolCall("test_gate", {}, { id: "call_gate" })], { stopReason: "toolUse" });
    }
    if (text.includes("Wait in model")) {
      const signal = options?.signal;
      if (signal && !signal.aborted) {
        await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      }
      return fauxAssistantMessage("Stopped.", { stopReason: "aborted" });
    }
  }
  const sawVoice = JSON.stringify(messages).includes("The sample is basalt");
  return fauxAssistantMessage(sawVoice ? "I saw the voice context." : "No voice context.");
};

export default { responses: Array.from({ length: 5 }, () => reply) } satisfies FauxScript;
