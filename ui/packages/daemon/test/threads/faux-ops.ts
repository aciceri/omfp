/**
 * The scripted model of the thread operation tests: a user message `hang` gets a reply only when the run is aborted,
 * `crash` makes the thread host's worker throw at its top level (a crashing host) and never answers, any other
 * message is answered `you said <text>`, `long` with a reply long enough to compact. The script titles its threads
 * (`titles: true`) as a real model does: a title request (the title instructions as its system prompt) gets the next
 * of {@link TITLES}.
 */

import { type AssistantMessage, type FauxResponseFactory, fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { FauxScript } from "../../src/pi/faux.ts";
import { TITLE_INSTRUCTIONS } from "../../src/pi/features/session-ops/api.ts";

/** The answers to the title requests, in order. */
const TITLES = ['Title: "Fixing the shopping cart."', "Cart fixes"];
let titled = 0;

function text(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((block) => (block.type === "text" ? String(block.text) : "")).join("");
}

const reply: FauxResponseFactory = (context, options) => {
  // pi turns the request's system prompt into a `system` message of the transcript the model gets.
  if (JSON.stringify(context.messages).includes(TITLE_INSTRUCTIONS)) {
    return fauxAssistantMessage(TITLES[titled++] ?? "Untitled");
  }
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
  titles: true,
} satisfies FauxScript & { titles: boolean };
