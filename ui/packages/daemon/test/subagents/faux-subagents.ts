/**
 * A scripted model for the subagent tests, shared by a thread's session and its subagents (one faux provider per
 * host): every turn answers from its transcript, by the session's first user message (a thread's prompt, or a
 * subagent's task). Delivered subagent results reach the model as user messages starting with "Subagent `".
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

/** The `omfp_eval` call a `block` subagent makes: the test answers it when it wants the subagent to go on. */
export const GATE_CALL = { code: "gate" };

type Message = Context["messages"][number];

function text(message: Message | undefined): string {
  if (message === undefined) return "";
  const content: unknown = message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block: { type: string; text?: string }) => (block.type === "text" ? (block.text ?? "") : ""))
    .join("");
}

function call(name: string, args: ToolCall["arguments"], id: string): AssistantMessage {
  return fauxAssistantMessage([fauxToolCall(name, args, { id })], { stopReason: "toolUse" });
}

/** A thread prompt that starts subagents: its task call, then a note, then what it saw of their results. */
function parent(context: Context, tasks: ToolCall["arguments"]): AssistantMessage {
  const last = context.messages.at(-1);
  const results = deliveredResults(context);
  if (last?.role === "toolResult") {
    return fauxAssistantMessage(last.isError ? `refused: ${text(last)}` : "spawned");
  }
  if (results.length === 0) return call("task", tasks, "call_spawn");
  return fauxAssistantMessage(`parent saw ${results.length}: ${results.join(" | ")}`);
}

/** The subagent results delivered to the session so far. */
function deliveredResults(context: Context): string[] {
  return context.messages
    .filter((message) => message.role === "user" && text(message).startsWith("Subagent `"))
    .map(text);
}

/** The system prompt and the tools (name → description) of the request: its `system` messages replayed in order. */
function system(context: Context): { prompt: string; tools: Map<string, string> } {
  const tools = new Map((context.tools ?? []).map((tool) => [tool.name, tool.description]));
  let prompt = context.systemPrompt ?? "";
  for (const message of context.messages) {
    if (message.role !== "system") continue;
    prompt += `\n${text(message)}\n${Object.values(message.sections ?? {}).join("\n")}`;
    for (const tool of message.toolsAdded ?? []) tools.set(tool.name, tool.description);
    for (const tool of message.toolsRemoved ?? []) tools.delete(tool.name);
  }
  return { prompt, tools };
}

function toolNames(context: Context): string[] {
  return [...system(context).tools.keys()].sort();
}

const reply: FauxResponseFactory = (context) => {
  const first = text(context.messages.find((message) => message.role === "user"));
  const last = context.messages.at(-1);
  switch (first) {
    case "spawn two":
      return parent(context, {
        context: "SHARED-CONTEXT",
        tasks: [
          { name: "Alpha", task: "say alpha" },
          { agent: "scout", task: "say beta" },
        ],
      });
    case "say alpha": {
      const shared = system(context).prompt.includes("SHARED-CONTEXT");
      const search = ["find", "grep", "ls"].every((name) => toolNames(context).includes(name));
      return fauxAssistantMessage(`alpha (shared context: ${shared}; search tools: ${search})`);
    }
    case "say beta":
      return fauxAssistantMessage(`beta tools ${toolNames(context).join(",")}`);
    case "spawn deeper":
      return parent(context, { tasks: [{ name: "Middle", task: "go deeper" }] });
    case "go deeper": {
      if (last?.role === "toolResult") return fauxAssistantMessage("middle spawned");
      const results = deliveredResults(context);
      if (results.length === 0) return call("task", { tasks: [{ name: "Leaf", task: "leaf" }] }, "call_middle");
      return fauxAssistantMessage(`middle got: ${results.join(" | ")}`);
    }
    case "spawn probe":
      return parent(context, { tasks: [{ name: "Probe", task: "probe" }] });
    case "probe":
      return fauxAssistantMessage(`probe has task: ${toolNames(context).includes("task")}`);
    case "spawn three levels":
      return parent(context, { tasks: [{ name: "Top", task: "go two deeper" }] });
    case "go two deeper": {
      if (last?.role === "toolResult") return fauxAssistantMessage("top spawned");
      const results = deliveredResults(context);
      if (results.length === 0) return call("task", { tasks: [{ name: "Middle", task: "go deeper" }] }, "call_top");
      return fauxAssistantMessage(`top got: ${results.join(" | ")}`);
    }
    case "leaf":
      return fauxAssistantMessage(`leaf has task: ${toolNames(context).includes("task")}`);
    case "spawn blocked":
      return parent(context, { tasks: [{ name: "Blocked", task: "block" }] });
    case "block": {
      const toolResult = context.messages.findIndex((message) => message.role === "toolResult");
      if (toolResult < 0) return call("omfp_eval", GATE_CALL, "call_gate");
      const steered = context.messages
        .slice(toolResult)
        .filter((message) => message.role === "user")
        .map(text);
      return fauxAssistantMessage(`unblocked; steered: ${steered.length === 0 ? "no" : steered.join(", ")}`);
    }
    case "wait for blocked": {
      if (last?.role === "toolResult" && last.toolName === "task") return call("task_wait", {}, "call_wait");
      if (last?.role === "toolResult" && last.toolName === "task_wait")
        return fauxAssistantMessage(`waited: ${text(last)}`);
      return parent(context, { tasks: [{ name: "Blocked", task: "block" }] });
    }
    case "wait after end": {
      // Blocks on the gate until the test saw `Quick` end, then waits: its result is queued as a follow-up by then.
      if (last?.role === "toolResult" && last.toolName === "task") return call("omfp_eval", GATE_CALL, "call_gate");
      if (last?.role === "toolResult" && last.toolName === "omfp_eval") return call("task_wait", {}, "call_wait");
      if (last?.role === "toolResult" && last.toolName === "task_wait")
        return fauxAssistantMessage(`waited: ${text(last)}`);
      return parent(context, { tasks: [{ name: "Quick", task: "say alpha" }] });
    }
    case "spawn poet": {
      const { prompt } = system(context);
      if (!prompt.includes("`poet` (project): Writes poems.") || !prompt.includes("`critic` (user): Criticizes.")) {
        return fauxAssistantMessage(`unlisted: ${prompt}`);
      }
      return parent(context, { tasks: [{ agent: "poet", task: "write a poem" }] });
    }
    case "write a poem":
      return fauxAssistantMessage(
        `poem: marker ${system(context).prompt.includes("POET-MARKER")} tools ${toolNames(context).join(",")}`,
      );
    case "spawn hung":
      return parent(context, { tasks: [{ name: "Hung", task: "hang" }] });
    case "hang":
      // An eval that never ends: the subagent runs until its host goes away.
      return call("omfp_eval", { code: "await new Promise(() => {})" }, "call_hang");
    case "spawn shell":
      return parent(context, { tasks: [{ name: "Shell", task: "run a command" }] });
    case "run a command":
      // A tool the thread's approval mode asks about: the answer comes back as the tool's result.
      if (last?.role === "toolResult") return fauxAssistantMessage(`bash said: ${text(last)}`);
      return call("bash", { command: "echo approved" }, "call_bash");
    case "spawn jobber":
      return parent(context, { tasks: [{ name: "Jobber", task: "run a job" }] });
    case "run a job": {
      // A background job of the subagent's own, waited for: its end must reach this session, not the thread's.
      const waited = context.messages.findLast(
        (message) => message.role === "toolResult" && message.toolName === "job_wait",
      );
      if (waited !== undefined) return fauxAssistantMessage(`job said: ${text(waited)}`);
      if (last?.role === "toolResult" && last.toolName === "job_start") return call("job_wait", {}, "call_job_wait");
      return call("job_start", { command: "echo child-job" }, "call_job_start");
    }
    case "spawn leaver":
      return parent(context, { tasks: [{ name: "Leaver", task: "leave a job running" }] });
    case "leave a job running": {
      // Starts a job and ends its turn at once: the job's end comes later, as a message to this subagent.
      const ended = context.messages.findLast(
        (message) => message.role === "user" && text(message).startsWith("Background job"),
      );
      if (ended !== undefined) return fauxAssistantMessage(`job said: ${text(ended)}`);
      if (last?.role === "toolResult" && last.toolName === "job_start") return fauxAssistantMessage("left it running");
      const gated = "while [ ! -e go-leaver ]; do sleep 0.02; done; echo leaver-out";
      return call("job_start", { command: gated }, "call_leave");
    }
    case "spawn carder":
      return parent(context, { tasks: [{ name: "Carder", task: "show a card" }] });
    case "show a card":
      if (last?.role === "toolResult") return fauxAssistantMessage(`card said: ${text(last)}`);
      return call("omfp_card", { code: "export default () => null", wait: true }, "call_card");
    case "spawn ghost":
      return parent(context, { tasks: [{ agent: "ghost", task: "boo" }] });
    default:
      return fauxAssistantMessage(`unscripted: ${first}`);
  }
};

export default { responses: Array.from({ length: 400 }, () => reply) } satisfies FauxScript;
