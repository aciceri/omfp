/** Answer from the conversation the faux model actually receives, not from the thread's UI state. */
import { type FauxResponseFactory, fauxAssistantMessage } from "@earendil-works/pi-ai";

const reply: FauxResponseFactory = async ({ messages }, options) => {
  if (JSON.stringify(messages.at(-1)).includes("Hold this run.")) {
    const signal = options?.signal;
    if (signal && !signal.aborted) {
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
    }
    return fauxAssistantMessage("Stopped.", { stopReason: "aborted" });
  }
  const context = JSON.stringify(messages.slice(0, -1));
  return fauxAssistantMessage(
    context.includes("violet lantern seven") ? "received voice context" : "missing voice context",
  );
};

export default { responses: [reply, reply] };
