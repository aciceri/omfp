/**
 * The scripted model of the thread operation tests: a user message `hang` gets a reply only when the run is aborted,
 * `crash` makes the thread host's worker throw at its top level (a crashing host) and never answers, any other
 * message is answered `you said <text>`, `long` with a reply long enough to compact. Titles come from their own scripted answers (`titles`).
 */

import { type AssistantMessage, type FauxResponseFactory, fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { FauxScript } from "../../src/pi/faux.ts";

function text(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((block) => (block.type === "text" ? String(block.text) : "")).join("");
}

const reply: FauxResponseFactory = (context, options) => {
  const last = context.messages.at(-1);
  const said = last?.role === "user" ? text(last.content).trim() : "";
  if (said === "hang" || said === "crash") {
    if (said === "crash") {
      setTimeout(() => {
        throw new Error("the scripted model crashed its host");
      }, 0);
    }
    const { promise, resolve } = Promise.withResolvers<AssistantMessage>();
    options?.signal?.addEventListener("abort", () =>
      resolve(fauxAssistantMessage("", { stopReason: "aborted", errorMessage: "aborted" })),
    );
    return promise;
  }
  if (said === "long") return fauxAssistantMessage("words ".repeat(30_000));
  return fauxAssistantMessage(`you said ${said}`);
};

export default {
  responses: Array.from({ length: 64 }, () => reply),
  titles: [fauxAssistantMessage('Title: "Fixing the shopping cart."'), fauxAssistantMessage("Cart fixes")],
} satisfies FauxScript & { titles: unknown[] };
