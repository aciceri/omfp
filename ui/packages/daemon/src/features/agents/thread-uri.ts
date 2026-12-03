/**
 * `thread://` for agents (AGT-430..AGT-433), served by `agents.read`: `thread://<id>` is a thread's transcript as text,
 * from the kernel's topic of the thread (its newest session file when its host is not running, `hydrate`), so reading
 * never starts the thread's host. Each message is one `[role] text` paragraph; a tool call is one `[tool]` line, its
 * name and first argument then a summary of its result. Bare `thread://` lists the caller's child threads (AGT-420).
 */

import type { AgentMessage, ThreadState, ToolResultMessage, UserContent } from "@omfp/core";
import type { KernelContext } from "../../kernel/context.ts";
import type { ThreadRuntime } from "../../kernel/threads.ts";
import { toolIntent } from "../subagents.ts";
import { THREAD_SCHEME, type UriContent } from "./contract.ts";

/** Characters of a tool result's first line its `[tool]` line keeps. */
const SUMMARY_CHARS = 120;

/** `thread://<rest>` read by the agent of thread `callerId`. */
export async function readThread(k: KernelContext, callerId: string, rest: string): Promise<UriContent> {
  const id = rest.replace(/\/+$/, "");
  if (id === "") return { text: listChildren(k, callerId), contentType: "text/plain" };
  const thread = k.threads.require(id);
  await thread.hydrate();
  return { text: transcript(thread), contentType: "text/plain" };
}

/** One line per child of `callerId`: its URL, title, state and whether it is read-only. */
function listChildren(k: KernelContext, callerId: string): string {
  const lines = k.threads
    .list()
    .filter((thread) => thread.row.parentThreadId === callerId)
    .map((thread) => {
      const flags = [threadState(thread), ...(thread.row.readOnly ? ["read-only"] : [])].join(", ");
      return `${THREAD_SCHEME}${thread.id}  ${thread.row.title} (${flags})`;
    });
  return lines.length === 0 ? "This thread has no child threads." : lines.join("\n");
}

/** What the thread is doing, as its summary shows it. */
function threadState(thread: ThreadRuntime): string {
  if (thread.row.archivedAt !== null) return "archived";
  if (thread.needsAttention) return "needs input";
  const { process, settled } = thread.state;
  if (process.state === "failed") return "failed";
  if ((process.state === "running" || process.state === "starting") && !settled) return "running";
  return "idle";
}

/** The thread's header, then its messages. */
function transcript(thread: ThreadRuntime): string {
  const { row, state } = thread;
  const flags = [
    threadState(thread),
    ...(row.parentThreadId === null ? [] : [`child of ${THREAD_SCHEME}${row.parentThreadId}`]),
    ...(row.readOnly ? ["read-only"] : []),
  ].join(", ");
  const parts = [`${THREAD_SCHEME}${thread.id}  ${row.title} (${flags})`, ...messages(state)];
  if (parts.length === 1) parts.push("(no messages yet)");
  return parts.join("\n\n");
}

/** Each message of the transcript as a paragraph, the one streaming last. */
function messages(state: ThreadState): string[] {
  const results = new Map<string, ToolResultMessage>();
  for (const { message } of state.transcript) {
    if (message.role === "toolResult" && message.toolCallId !== undefined) results.set(message.toolCallId, message);
  }
  const running = state.tools.filter((run) => run.status === "running").map((run) => run.tool_call_id);
  const paragraphs = state.transcript.flatMap(({ message }) => paragraph(message, results, running));
  if (state.streaming !== null) {
    paragraphs.push(
      ...paragraph({ ...state.streaming.message, role: "assistant" }, results, running).map((text) =>
        text.replace(/^\[assistant\]/, "[assistant, writing]"),
      ),
    );
  }
  return paragraphs;
}

function paragraph(message: AgentMessage, results: Map<string, ToolResultMessage>, running: string[]): string[] {
  const fields: Readonly<Record<string, unknown>> = message;
  switch (message.role) {
    case "user":
      return [`[user] ${contentText(message.content)}`];
    case "assistant": {
      const lines: string[] = [];
      const text = (message.content ?? [])
        .flatMap((block) => (block.type === "text" && block.text?.trim() ? [block.text.trim()] : []))
        .join("\n");
      if (text !== "") lines.push(`[assistant] ${text}`);
      const calls = (message.content ?? []).flatMap((block) => (block.type === "toolCall" ? [block] : []));
      if (calls.length > 0) {
        lines.push(
          calls
            .map(
              (call) =>
                `[tool] ${toolIntent(call.name ?? "tool", call.arguments)} → ${outcome(call.id ?? "", results, running)}`,
            )
            .join("\n"),
        );
      }
      if (typeof message.errorMessage === "string" && message.errorMessage !== "") {
        lines.push(`[assistant ${message.stopReason ?? "error"}] ${message.errorMessage}`);
      }
      return lines;
    }
    case "bashExecution": {
      const command = typeof fields.command === "string" ? fields.command : "";
      const output = typeof fields.output === "string" ? fields.output : "";
      const code = typeof fields.exitCode === "number" ? fields.exitCode : undefined;
      const end = fields.cancelled === true ? "cancelled" : code !== undefined && code !== 0 ? `exit ${code}` : "";
      return [`[user !command] ${command} → ${summary(output, end)}`];
    }
    case "custom": {
      const kind = typeof fields.customType === "string" ? fields.customType : "custom";
      return [`[${kind}] ${contentText(fields.content as UserMessageContent)}`];
    }
    case "compactionSummary":
    case "branchSummary":
      return typeof fields.summary === "string" ? [`[${message.role}] ${fields.summary}`] : [];
    default:
      return [];
  }
}

type UserMessageContent = string | UserContent[] | undefined;

function contentText(content: UserMessageContent): string {
  if (typeof content === "string") return content;
  return (content ?? []).map((block) => (block.type === "text" ? (block.text ?? "") : "[image]")).join("\n");
}

/** How tool call `id` ended: its result's first line, cut, and how many lines follow. */
function outcome(id: string, results: Map<string, ToolResultMessage>, running: string[]): string {
  const result = results.get(id);
  if (result === undefined) return running.includes(id) ? "running" : "no result";
  return summary(contentText(result.content), result.isError === true ? "error" : "");
}

/** `text`'s first non-empty line, cut, with the lines after it counted; `failure` first when there is one. */
function summary(text: string, failure: string): string {
  const lines = text.split("\n").filter((line) => line.trim() !== "");
  const first = (lines[0] ?? "").trim();
  const cut = first.length > SUMMARY_CHARS ? `${first.slice(0, SUMMARY_CHARS - 1)}…` : first;
  const more = lines.length > 1 ? ` (+${lines.length - 1} lines)` : "";
  const body = cut === "" ? "(no output)" : `${cut}${more}`;
  return failure === "" ? body : `${failure}: ${body}`;
}
