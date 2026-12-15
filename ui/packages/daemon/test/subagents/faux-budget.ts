/**
 * A scripted model, with thinking levels, for the subagent budget and effort tests, run by parents and children alike
 * and answering by the thread's first user message: `spawn spender` starts a child with a budget of 2 model requests
 * whose task, `spend`, lists the folder at every turn and never ends by itself; `spawn thinker <effort>` starts a child
 * with that effort which answers with the thinking level of its request; `spawn modelled` starts one with a `model` and no
 * effort. A parent says `parent saw: <the delivered result>`.
 */

import {
  type AssistantMessage,
  type Context,
  type FauxResponseFactory,
  fauxAssistantMessage,
  fauxToolCall,
  type ToolCall,
} from "@earendil-works/pi-ai";
import type { FauxScript } from "../../src/pi/faux.ts";

type Message = Context["messages"][number];

function text(message: Message | undefined): string {
  const content: unknown = message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block: { type: string; text?: string }) => (block.type === "text" ? (block.text ?? "") : ""))
    .join("");
}

function call(name: string, args: ToolCall["arguments"], id: string): AssistantMessage {
  return fauxAssistantMessage([fauxToolCall(name, args, { id })], { stopReason: "toolUse" });
}

/** A parent: its task call, then a note, then the result delivered to it. */
function parent(context: Context, tasks: ToolCall["arguments"]): AssistantMessage {
  const last = context.messages.at(-1);
  if (last?.role === "toolResult") return fauxAssistantMessage(last.isError ? `refused: ${text(last)}` : "spawned");
  if (last?.role === "user" && text(last).startsWith("Subagent `"))
    return fauxAssistantMessage(`parent saw: ${text(last)}`);
  return call("task", tasks, "call_spawn");
}

const reply: FauxResponseFactory = (context, options) => {
  const first = text(context.messages.find((message) => message.role === "user"));
  if (first.startsWith("spawn thinker ")) {
    const effort = first.slice("spawn thinker ".length);
    return parent(context, { tasks: [{ name: "Thinker", task: "think", effort }] });
  }
  switch (first) {
    case "spawn spender":
      return parent(context, { tasks: [{ name: "Spender", task: "spend", budget: 2 }] });
    case "spend":
      // Stubborn: the wrap-up notice changes nothing.
      return call("ls", { path: "." }, `call_ls_${context.messages.length}`);
    case "spawn modelled":
      return parent(context, { tasks: [{ name: "Modelled", task: "think", model: "faux-thinking" }] });
    case "spawn plain":
      return parent(context, { tasks: [{ name: "Plain", task: "think" }] });
    case "think":
      return fauxAssistantMessage(`thought at ${options?.reasoning ?? "off"}`);
    default:
      return fauxAssistantMessage(`unscripted: ${first}`);
  }
};

export default {
  responses: Array.from({ length: 100 }, () => reply),
  model: {
    id: "faux-thinking",
    name: "Faux thinking",
    reasoning: true,
    thinkingLevelMap: { xhigh: "xhigh", max: "max" },
  },
} satisfies FauxScript;
