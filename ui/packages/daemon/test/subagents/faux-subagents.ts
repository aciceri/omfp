/**
 * A scripted model for the subagent tests, run by every thread host of the daemon, parents and their child threads
 * alike: every turn answers from its transcript, by the thread's first user message (a parent's prompt, or a child's
 * task). Delivered subagent results reach the model as user messages starting with "Subagent `"; results ending while
 * the parent's run streams come together in one message, each starting a paragraph with "Subagent `".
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

/** A parent: its task call, then a note, then what it saw of its children's results. */
function parent(context: Context, tasks: ToolCall["arguments"]): AssistantMessage {
  const last = context.messages.at(-1);
  const results = deliveredResults(context);
  if (last?.role === "toolResult") {
    return fauxAssistantMessage(last.isError ? `refused: ${text(last)}` : "spawned");
  }
  if (results.length === 0) return call("task", tasks, "call_spawn");
  return fauxAssistantMessage(`parent saw ${results.length}: ${results.join(" | ")}`);
}

/** The subagent results delivered to the session so far, one per result whether they came alone or together. */
function deliveredResults(context: Context): string[] {
  return context.messages
    .filter((message) => message.role === "user" && text(message).startsWith("Subagent `"))
    .flatMap((message) => text(message).split(/\n\n(?=Subagent `)/));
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

/**
 * A child that runs a command waiting for the file `gate` in the workspace folder, then says which messages reached
 * it meanwhile (steers, follow-ups).
 */
function blocked(context: Context, gate: string): AssistantMessage {
  const toolResult = context.messages.findIndex((message) => message.role === "toolResult");
  if (toolResult < 0) {
    return call("bash", { command: `while [ ! -e ${gate} ]; do sleep 0.05; done; echo released` }, "call_gate");
  }
  const later = context.messages
    .slice(toolResult)
    .filter((message) => message.role === "user")
    .map(text);
  return fauxAssistantMessage(`unblocked; told: ${later.length === 0 ? "nothing" : later.join(", ")}`);
}

/** The first child thread id a `task` result lists. */
function childId(context: Context): string {
  const result = context.messages.find((message) => message.role === "toolResult" && message.toolName === "task");
  return /`([0-9A-HJKMNP-TV-Z]{26})`/.exec(text(result))?.[1] ?? "";
}

const reply: FauxResponseFactory = (context) => {
  const first = text(context.messages.find((message) => message.role === "user"));
  const last = context.messages.at(-1);
  const lastTool = last?.role === "toolResult" ? last.toolName : undefined;
  const panel = /^review panel\n\nReview commit ([a-f0-9]{40,64}) in this checkout\./.exec(first);
  if (panel) {
    if (last?.role !== "toolResult") return call("read", { path: "panel" }, "inspect-patch");
    if (last.isError || text(last).trim() !== "panel")
      return fauxAssistantMessage("The panel file is missing or incorrect.");
    return fauxAssistantMessage(`APPROVE ${panel[1]}\nChecked the panel file.`);
  }
  switch (first) {
    case "swarm worker":
      if (last?.role === "toolResult" && last.isError) return fauxAssistantMessage("failed swarm tool");
      if (lastTool === "task") return call("task_wait", {}, "yield");
      if (lastTool === "task_wait") return fauxAssistantMessage(text(last));
      if (last?.role === "user" && text(last).includes("panel-review"))
        return fauxAssistantMessage("reviewed and ready");
      return call("task", { tasks: [{ id: "panel-review", goal: "review", on: "Work" }] }, "delegate");
    case "review in parallel":
      return parent(context, {
        tasks: [
          { name: "Left", task: "build left" },
          { name: "Right", task: "build right" },
        ],
      });
    case "build left":
    case "build right": {
      const side = first === "build left" ? "left" : "right";
      if (last?.role === "toolResult" && last.isError) return fauxAssistantMessage(`failed: ${text(last)}`);
      if (lastTool === "write") {
        return call("task", { tasks: [{ name: "Review", task: `review ${side}` }] }, "call_delegate");
      }
      if (lastTool === "task") return call("task_wait", {}, "call_wait");
      if (lastTool === "task_wait") return fauxAssistantMessage(`finished ${side} ${text(last)}`);
      return call("write", { path: `${side}.txt`, content: `proof-${side}` }, "call_write");
    }
    case "review left":
    case "review right": {
      const side = first === "review left" ? "left" : "right";
      if (last?.role === "toolResult") {
        return fauxAssistantMessage(last.isError ? "review failed" : `verified ${text(last)}`);
      }
      return call("read", { path: `${side}.txt` }, "call_read");
    }
    case "spawn two":
      return parent(context, {
        context: "SHARED-CONTEXT",
        tasks: [
          { name: "Alpha", task: "say alpha" },
          { name: "Beta", agent: "scout", task: "say beta" },
        ],
      });
    case "wait for two": {
      // Both results through `task_wait`, in the run that started them: none comes again as a message.
      const waits = context.messages.filter(
        (message) => message.role === "toolResult" && message.toolName === "task_wait",
      );
      if (lastTool === "task" || (lastTool === "task_wait" && waits.length === 1)) {
        return call("task_wait", {}, `call_wait_${waits.length + 1}`);
      }
      if (lastTool === "task_wait") return fauxAssistantMessage(`waited: ${waits.map(text).join(" || ")}`);
      return call(
        "task",
        {
          context: "SHARED-CONTEXT",
          tasks: [
            { name: "Alpha", task: "say alpha" },
            { name: "Beta", agent: "scout", task: "say beta" },
          ],
        },
        "call_spawn",
      );
    }
    case "say alpha": {
      const shared = system(context).prompt.includes("SHARED-CONTEXT");
      const search = ["find", "grep", "ls"].every((name) => toolNames(context).includes(name));
      return fauxAssistantMessage(`alpha (shared context: ${shared}; search tools: ${search})`);
    }
    case "say beta":
      return fauxAssistantMessage(
        `beta tools ${toolNames(context)
          .filter((name) => !name.startsWith("omfp"))
          .join(",")}`,
      );
    case "steer blocked": {
      // Steers its read-only child through the protocol, as any agent may, then waits for its result.
      if (lastTool === "task") {
        return call(
          "omfp_call",
          { method: "thread.steer", params: { threadId: childId(context), text: "from parent" } },
          "call_steer",
        );
      }
      if (lastTool === "omfp_call") return call("task_wait", {}, "call_wait");
      if (lastTool === "task_wait") return fauxAssistantMessage(`waited: ${text(last)}`);
      return call("task", { tasks: [{ name: "Blocked", task: "block" }] }, "call_spawn");
    }
    case "block":
      return blocked(context, "go-block");
    case "spawn interactive":
      return parent(context, { tasks: [{ name: "Open", task: "block open", interactive: true }] });
    case "block open":
      // Continued by the user after its task ended: "block again" runs a command waiting for `go-again`.
      if (last?.role === "user" && text(last) === "block again") {
        return call("bash", { command: "while [ ! -e go-again ]; do sleep 0.05; done; echo again" }, "call_again");
      }
      return blocked(context, "go-open");
    case "spawn blocked":
      return parent(context, { tasks: [{ name: "Blocked", task: "block" }] });
    case "spawn probe":
      return parent(context, { tasks: [{ name: "Probe", task: "probe" }] });
    case "probe":
      return fauxAssistantMessage(`probe has task: ${toolNames(context).includes("task")}`);
    case "read children": {
      // Reads its child's transcript through `thread://`, then tries tools that refuse it.
      const reads = context.messages.filter((message) => message.role === "toolResult" && message.toolName === "read");
      const child = `thread://${childId(context)}`;
      if (lastTool === "task") return call("task_wait", {}, "call_wait");
      if (lastTool === "task_wait") return call("read", { path: "thread://" }, "call_list");
      if (lastTool === "read" && reads.length === 1) return call("read", { path: child }, "call_read");
      if (lastTool === "read" && reads.length === 2) {
        return call("read", { path: child, offset: 3, limit: 1 }, "call_page");
      }
      if (lastTool === "read") return call("ls", { path: child }, "call_ls");
      if (lastTool === "ls") return call("grep", { pattern: "listed", path: child }, "call_grep");
      if (lastTool === "grep") {
        return fauxAssistantMessage(`read done; conventions: ${system(context).prompt.includes("read thread://<id>")}`);
      }
      return call("task", { tasks: [{ name: "Lister", task: "read two files" }] }, "call_spawn");
    }
    case "read two files": {
      const reads = context.messages.filter((message) => message.role === "toolResult").length;
      if (reads === 0) return call("read", { path: "missing.txt" }, "call_missing");
      if (reads === 1) return call("read", { path: "notes.txt" }, "call_notes");
      return fauxAssistantMessage("listed");
    }
    case "spawn relay":
      return parent(context, { tasks: [{ name: "Relay", agent: "relay", task: "relay plain" }] });
    case "relay plain":
      // A kind listing its tools starts one without: the grandchild runs the relay's tools.
      if (lastTool === "task") return call("task_wait", {}, "call_wait");
      if (lastTool === "task_wait") return fauxAssistantMessage(`relayed: ${text(last)}`);
      return call("task", { tasks: [{ name: "Plain", task: "say tools" }] }, "call_spawn");
    case "say tools":
      return fauxAssistantMessage(
        `plain tools ${toolNames(context)
          .filter((name) => !name.startsWith("omfp"))
          .join(",")}`,
      );
    case "wait for blocked two": {
      // One `task_wait`; whatever it did not hand over comes later as a message.
      if (lastTool === "task") return call("task_wait", {}, "call_wait");
      if (lastTool === "task_wait") return fauxAssistantMessage(`waited: ${text(last)}`);
      const results = deliveredResults(context);
      if (results.length > 0) return fauxAssistantMessage(`then saw: ${results.join(" | ")}`);
      return call(
        "task",
        {
          tasks: [
            { name: "First", task: "block" },
            { name: "Second", task: "block" },
          ],
        },
        "call_spawn",
      );
    }
    case "spawn holder":
      return parent(context, { tasks: [{ name: "Holder", task: "hold then delegate" }] });
    case "hold then delegate":
      // Waits for `go-hold` (its parent is deleted meanwhile), then delegates and relays what its own child read.
      if (lastTool === undefined && last?.role === "user") {
        return call("bash", { command: "while [ ! -e go-hold ]; do sleep 0.05; done; echo released" }, "call_gate");
      }
      if (lastTool === "bash") return call("task", { tasks: [{ name: "Grand", task: "read plan" }] }, "call_spawn");
      if (lastTool === "task") return call("task_wait", {}, "call_wait");
      return fauxAssistantMessage(`held: ${text(last)}`);
    case "read plan":
      if (lastTool === "read") return fauxAssistantMessage(`plan: ${text(last)}`);
      return call("read", { path: "local://plan.md" }, "call_plan");
    case "plan and delegate": {
      // A todo list, a subagent for its first task, then the end of the turn while it runs; once its result came,
      // it stops with the list still open, and closes it when reminded.
      if (last?.role === "user" && text(last).includes("incomplete todo item")) {
        return call("todo", { op: "done", task: ["Delegate", "Review"] }, "call_todo_done");
      }
      if (lastTool === "todo" && context.messages.some((message) => text(message).includes("incomplete todo item"))) {
        return fauxAssistantMessage("all done");
      }
      if (lastTool === "todo") return call("task", { tasks: [{ name: "Blocked", task: "block" }] }, "call_spawn");
      if (lastTool === "task") return fauxAssistantMessage("waiting for Blocked");
      if (deliveredResults(context).length > 0) return fauxAssistantMessage("reviewed");
      return call("todo", { op: "init", items: ["Delegate", "Review"] }, "call_todo_init");
    }
    case "plan and create": {
      // A todo list, a child thread made with `threads.create` (no `task`: nothing will report to it), then the end of
      // the turn; reminded, it closes the list.
      if (last?.role === "user" && text(last).includes("incomplete todo item")) {
        return call("todo", { op: "done", task: "Delegate" }, "call_todo_done");
      }
      if (lastTool === "todo" && context.messages.some((message) => text(message).includes("incomplete todo item"))) {
        return fauxAssistantMessage("all done");
      }
      if (lastTool === "todo") {
        const prompt = system(context).prompt;
        const threadId = /your thread id is ([0-9A-HJKMNP-TV-Z]{26})/.exec(prompt)?.[1] ?? "";
        const workspaceId = /\(ID: ([^)]+)\)/.exec(prompt)?.[1] ?? "";
        return call(
          "omfp_call",
          {
            method: "threads.create",
            params: { workspace: { id: workspaceId }, parentThreadId: threadId, prompt: "block" },
          },
          "call_create",
        );
      }
      if (lastTool === "omfp_call") return fauxAssistantMessage(`created: ${text(last).slice(0, 80)}`);
      return call("todo", { op: "init", items: ["Delegate"] }, "call_todo_init");
    }
    case "spawn ghost":
      return parent(context, { tasks: [{ agent: "ghost", task: "boo" }] });
    case "abort with finished child": {
      const results = deliveredResults(context);
      if (results.length > 0) return fauxAssistantMessage(`parent saw ${results.length}: ${results.join(" | ")}`);
      if (last?.role === "user" && text(last) === "after abort") return fauxAssistantMessage("continued");
      if (lastTool === "task") {
        return call(
          "bash",
          { command: "while [ ! -e go-parent-abort ]; do sleep 0.05; done; echo released" },
          "call_hold",
        );
      }
      return call("task", { tasks: [{ name: "Fast", task: "say alpha" }] }, "call_spawn");
    }
    case "spawn builder":
      return parent(context, { tasks: [{ name: "Builder", task: "build in background" }] });
    case "build then ask via hook":
    case "build then ask via form":
    case "build in background": {
      // Starts a job waiting for the file `go-build`, ends its run, then reports the job's end once it reads it.
      const end = context.messages.find(
        (message) => message.role === "user" && text(message).startsWith("Background job"),
      );
      if (end !== undefined) return fauxAssistantMessage(`build ended: ${text(end).split("\n")[0]}`);
      if (lastTool === "job_start" && first === "build then ask via form")
        return call("ask", { html: '<form><input name="project"></form>' }, "after-build");
      if (lastTool === "job_start" && first === "build then ask via hook")
        return call("task", { tasks: [{ id: "check", goal: "review", on: "Work" }] }, "after-build");
      if (lastTool === "job_start" || lastTool === "task") return fauxAssistantMessage("build started");
      return call(
        "job_start",
        { command: "while [ ! -e go-build ]; do sleep 0.05; done; exit 3", name: "build" },
        "call_build",
      );
    }
    default:
      return fauxAssistantMessage(`unscripted: ${first}`);
  }
};

export default { responses: Array.from({ length: 400 }, () => reply) } satisfies FauxScript;
