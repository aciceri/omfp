/**
 * `thread://` for agents (AGT-430..AGT-433), served by `agents.read`: `thread://<id>` is a thread's transcript as text,
 * from the kernel's topic of the thread (its newest session file when its host is not running, `hydrate`), so reading
 * never starts the thread's host. Each message is one `[role] text` paragraph; a tool call is one `[tool]` line, its
 * name and first argument then a summary of its result. Bare `thread://` lists the caller's child threads (AGT-420).
 * Both lines of a thread carry what the kernel knows of its run (AGT-430, AGT-431): how long it has run or since it
 * ended, its model requests and cost, and its context use while its host runs; a fact the kernel does not know is left
 * out.
 */

import type { AgentMessage, ThreadState, ToolResultMessage, UserContent } from "@omfp/core";
import type { KernelContext } from "../../kernel/context.ts";
import type { ThreadRuntime } from "../../kernel/threads.ts";
import { type SessionFacts, SessionOps } from "../../pi/features/session-ops/api.ts";
import { childRun, toolIntent, usage } from "../subagents.ts";
import { THREAD_SCHEME, type UriContent } from "./contract.ts";

/** Characters of a tool result's first line its `[tool]` line keeps. */
const SUMMARY_CHARS = 120;

/** `thread://<rest>` read by the agent of thread `callerId`. */
export async function readThread(k: KernelContext, callerId: string, rest: string): Promise<UriContent> {
  const id = rest.replace(/\/+$/, "");
  if (id === "") return { text: await listChildren(k, callerId), contentType: "text/plain" };
  const thread = k.threads.require(id);
  await thread.hydrate();
  return { text: await transcript(k, thread), contentType: "text/plain" };
}

/** One line per child of `callerId`: its URL, title and {@link facts}. */
async function listChildren(k: KernelContext, callerId: string): Promise<string> {
  const lines = await Promise.all(
    k.threads
      .list()
      .filter((thread) => thread.row.parentThreadId === callerId)
      .map(async (thread) => {
        await thread.hydrate();
        return header(thread, await facts(k, thread, false));
      }),
  );
  return lines.length === 0 ? "This thread has no child threads." : lines.join("\n");
}

/** `thread://<id>  <title> — <facts>`. */
function header(thread: ThreadRuntime, parts: string[]): string {
  return `${THREAD_SCHEME}${thread.id}  ${thread.row.title} — ${parts.join(" · ")}`;
}

/**
 * What the kernel knows of the thread: its state with how long it has run (or since its run ended), its parent when
 * `withParent`, its model requests, its cost, its context use and window, `read-only`. Only a running host is asked
 * (`SessionOps.facts`); a stopped one is never started.
 */
async function facts(k: KernelContext, thread: ThreadRuntime, withParent: boolean): Promise<string[]> {
  const { row, state } = thread;
  const run = childRun(k, thread.id);
  const now = Date.now();
  const live =
    thread.hostState === "running"
      ? await thread.call(SessionOps.facts, null).then(
          (answer) => answer as SessionFacts,
          () => undefined,
        )
      : undefined;
  const replies = state.transcript.filter((entry) => entry.message.role === "assistant").length;
  const requests = run?.requests ?? (replies > 0 ? replies : undefined);
  const cost = live?.usage.cost ?? (replies > 0 ? usage(state).cost : undefined);
  const context = live?.usage.context;
  let status = threadState(thread);
  if (run !== undefined) {
    status +=
      run.endedAt === undefined
        ? ` ${duration(now - run.startedAt)}`
        : `, ended ${duration(now - run.endedAt)} ago after ${duration(run.endedAt - run.startedAt)}`;
  }
  return [
    status,
    ...(withParent && row.parentThreadId !== null ? [`child of ${THREAD_SCHEME}${row.parentThreadId}`] : []),
    ...(requests === undefined ? [] : [`${requests} req`]),
    ...(cost === undefined ? [] : [`$${cost.toFixed(2)}`]),
    ...(context === undefined || context === null
      ? []
      : [`ctx ${compact(context.tokens)}/${compact(context.contextWindow)}`]),
    ...(row.readOnly ? ["read-only"] : []),
  ];
}

/** `ms` as `12s`, `4m12s` or `1h05m`. */
function duration(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m${String(seconds % 60).padStart(2, "0")}s`;
  return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, "0")}m`;
}

/** A token count as `950`, `120K` or `1.2M`. */
function compact(tokens: number): string {
  if (tokens >= 1_000_000) return `${Number((tokens / 1_000_000).toFixed(1))}M`;
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}K`;
  return String(tokens);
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
async function transcript(k: KernelContext, thread: ThreadRuntime): Promise<string> {
  const parts = [header(thread, await facts(k, thread, true)), ...messages(thread.state)];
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

type UserMessageContent = string | readonly UserContent[] | undefined;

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
