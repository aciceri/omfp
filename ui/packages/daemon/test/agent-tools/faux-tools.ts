/**
 * A scripted model for the agent tool tests, answering from the transcript. The prompt `plan` makes a two-phase todo
 * list, finishes its first task, stops with the second open, and finishes it once reminded; `stubborn` makes a
 * one-task list and stops twice without finishing it; `view` reads the list and stops; `flat` makes a list with
 * `items` and no `op`, then asks a question; `search` calls `web_search` and quotes its result; `ast` searches
 * `console.log($A)` under `src` with `ast_grep`, rewrites it to `logger.info($A)` with `ast_edit`, and says `rewritten`;
 * `waits` says the descriptions of `task_wait` and `job_wait` and the system prompt as JSON.
 */

import { type Context, type FauxResponseFactory, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { FauxScript } from "../../src/pi/faux.ts";

export const PLAN = [
  { phase: "Investigate", items: ["Read the code"] },
  { phase: "Fix", items: ["Write the tests"] },
];

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block: unknown) =>
      typeof block === "object" && block !== null && "text" in block && typeof block.text === "string"
        ? block.text
        : "",
    )
    .join("");
}

const isReminder = (text: string) => text.includes("incomplete todo item");

const todo = (id: string, args: Parameters<typeof fauxToolCall>[1]) =>
  fauxAssistantMessage([fauxToolCall("todo", args, { id })], { stopReason: "toolUse" });

/**
 * The descriptions of the waiting tools and the system prompt, as the model reads them: the request's, then its
 * `system` messages' changes in order.
 */
function waits(context: Context): { task_wait: string | undefined; job_wait: string | undefined; prompt: string } {
  const tools = new Map((context.tools ?? []).map((tool) => [tool.name, tool.description]));
  let prompt = context.systemPrompt ?? "";
  for (const message of context.messages) {
    if (message.role !== "system") continue;
    prompt += `\n${textOf(message.content)}\n${Object.values(message.sections ?? {}).join("\n")}`;
    for (const tool of message.toolsAdded ?? []) tools.set(tool.name, tool.description);
    for (const tool of message.toolsRemoved ?? []) tools.delete(tool.name);
  }
  return { task_wait: tools.get("task_wait"), job_wait: tools.get("job_wait"), prompt };
}

const reply: FauxResponseFactory = (context) => {
  const messages = context.messages;
  const last = messages.at(-1);
  const promptIndex = messages.findLastIndex(
    (message) => message.role === "user" && !isReminder(textOf(message.content)),
  );
  const asked = textOf(messages[promptIndex]?.content);
  const since = messages.slice(promptIndex + 1);
  const todoResults = since.filter((message) => message.role === "toolResult" && message.toolName === "todo").length;
  const reminded = since.some((message) => message.role === "user" && isReminder(textOf(message.content)));
  if (last?.role === "user" && isReminder(textOf(last.content))) {
    if (asked === "plan") return todo("call_done_tests", { op: "done", task: "Write the tests" });
    return fauxAssistantMessage("Still stopping.");
  }
  switch (asked) {
    case "plan":
      if (todoResults === 0) return todo("call_init", { op: "init", list: PLAN });
      if (todoResults === 1) return todo("call_done_read", { op: "done", task: "Read the code" });
      return fauxAssistantMessage(reminded ? "All done." : "Read the code.");
    case "stubborn":
      if (todoResults === 0) return todo("call_init", { op: "init", items: ["Never done"] });
      return fauxAssistantMessage("Stopping.");
    case "view":
      if (todoResults === 0) return todo("call_view", { op: "view" });
      return fauxAssistantMessage("Viewed.");
    case "flat":
      if (todoResults === 0) return todo("call_flat", { items: ["Only task"], phase: "Solo" });
      return fauxAssistantMessage("Should I go on?");
    case "search":
      if (last?.role === "toolResult") return fauxAssistantMessage(`searched: ${textOf(last.content)}`);
      return fauxAssistantMessage([fauxToolCall("web_search", { query: "bun 1.4" }, { id: "call_search" })], {
        stopReason: "toolUse",
      });
    case "ast":
      if (last?.role === "user") {
        return fauxAssistantMessage(
          [fauxToolCall("ast_grep", { pat: "console.log($A)", path: "src" }, { id: "call_grep" })],
          {
            stopReason: "toolUse",
          },
        );
      }
      if (last?.role === "toolResult" && last.toolName === "ast_grep") {
        const op = { pat: "console.log($A)", out: "logger.info($A)" };
        return fauxAssistantMessage([fauxToolCall("ast_edit", { ops: [op], paths: ["src"] }, { id: "call_edit" })], {
          stopReason: "toolUse",
        });
      }
      return fauxAssistantMessage("rewritten");
    case "waits":
      return fauxAssistantMessage(JSON.stringify(waits(context)));
    default:
      return fauxAssistantMessage("?");
  }
};

const script: FauxScript = { responses: Array.from({ length: 50 }, () => reply) };
export default script;
