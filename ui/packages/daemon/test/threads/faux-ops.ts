/**
 * The scripted model of the thread operation tests: a user message `hang` gets a reply only when the run is aborted,
 * `crash` makes the thread host's worker throw at its top level (a crashing host) and never answers, any other
 * message is answered `you said <text>` (plus `and showed <mimeType>…` for its images), `long` with a reply long
 * enough to compact, `hold <path>` with `held` once the file `<path>` exists. The script titles its threads
 * (`titles: true`) as a real model does: a title request (the title instructions as its system prompt) gets the next
 * of {@link TITLES}; a summary asked for with {@link SLOW_SUMMARY} comes after 2.5 s.
 */

import { existsSync, watch } from "node:fs";
import { dirname } from "node:path";
import { type AssistantMessage, type FauxResponseFactory, fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { FauxScript } from "../../src/pi/faux.ts";
import { TITLE_INSTRUCTIONS } from "../../src/pi/features/session-ops/api.ts";

/** Instructions of a compaction or a branch summary that the model answers after 2.5 s. */
export const SLOW_SUMMARY = "summarize slowly";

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
  // A summary asked for with these instructions takes a while, as a real model's does.
  if (JSON.stringify(context.messages).includes(SLOW_SUMMARY)) {
    return new Promise((resolve) => setTimeout(() => resolve(fauxAssistantMessage("A slow summary.")), 2_500));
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
  if (said.startsWith("hold ")) {
    const path = said.slice("hold ".length);
    const { promise, resolve } = Promise.withResolvers<AssistantMessage>();
    const watcher = watch(dirname(path), () => release());
    const release = () => {
      if (!existsSync(path)) return;
      watcher.close();
      resolve(fauxAssistantMessage("held"));
    };
    release();
    return promise;
  }
  if (said === "long") return fauxAssistantMessage("words ".repeat(30_000));
  const images =
    last?.role === "user" && Array.isArray(last.content)
      ? last.content.flatMap((block) => (block.type === "image" ? [block.mimeType] : []))
      : [];
  return fauxAssistantMessage(`you said ${said}${images.length > 0 ? ` and showed ${images.join(", ")}` : ""}`);
};

export default {
  responses: Array.from({ length: 64 }, () => reply),
  titles: true,
} satisfies FauxScript & { titles: boolean };
