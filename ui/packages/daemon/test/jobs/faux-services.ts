/**
 * A scripted model for the tests of named jobs, readiness, notified lines and `job://`: each prompt (the thread's first
 * user message) runs a fixed sequence of tool calls, one per turn, then says what it got; a message of one of its jobs
 * (a notified line or an end, `Background job …`) gets `heard: <its text, lines joined by " | ">`. `ready port <n>`
 * starts a TCP listener on port n.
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
import { gated } from "./faux-background.ts";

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

/** `[name, args]` of each step of a prompt, in order; the reply once they are done. */
function steps(prompt: string): { calls: [string, ToolCall["arguments"]][]; done: (results: Message[]) => string } {
  const port = /^ready port (\d+)$/.exec(prompt)?.[1];
  if (port !== undefined) {
    const listener = `Bun.listen({ hostname: '127.0.0.1', port: ${port}, socket: { data() {} } }); setInterval(() => {}, 1e9)`;
    return {
      calls: [["job_start", { command: `exec ${process.execPath} -e "${listener}"`, ready: { port: Number(port) } }]],
      done: ([start]) => `done: ${text(start)}`,
    };
  }
  const plain = (args: ToolCall["arguments"]) => ({
    calls: [["job_start", args]] as [string, ToolCall["arguments"]][],
    done: ([start]: Message[]) =>
      `done: ${text(start)}${start?.role === "toolResult" && start.isError ? " [error]" : ""}`,
  });
  switch (prompt) {
    case "ready log":
      return plain({
        command: `echo booting; echo "server ready on 8080"; ${gated("go-never", "x")}`,
        name: "web",
        ready: { log: "ready on \\d+" },
      });
    case "ready timeout":
      return plain({
        command: `echo starting; echo still-starting; ${gated("go-never", "x")}`,
        ready: { log: "never-printed", timeout: 0.3 },
      });
    case "ready ended":
      return plain({ command: "echo oops; exit 2", ready: { log: "ready" } });
    case "notify":
      return plain({
        command: `echo "PING one"; echo other; ${gated("go-notify", "done")}; echo "PING two"`,
        name: "pinger",
        notify: "^PING",
      });
    case "flood":
      return plain({
        command: `for i in $(seq 1 30); do echo "HIT $i"; done; ${gated("go-flood", "done")}`,
        notify: "^HIT",
      });
    // `^(a+)+$` backtracks without end on many `a`s and a `!`: matching it there must not stall the kernel.
    case "slow notify":
      return plain({
        command: `echo aaa; echo ${"a".repeat(40)}!; echo aa; ${gated("go-slow", "done")}`,
        name: "slow",
        notify: "^(a+)+$",
      });
    case "slow ready":
      return plain({ command: `echo ${"a".repeat(40)}!; ${gated("go-never", "x")}`, ready: { log: "^(a+)+$" } });
    case "progress":
      return {
        calls: [
          ["job_start", { command: gated("go-progress", "done"), name: "worker" }],
          ["job_progress", { id: "worker", percent: 25, note: "Working" }],
          ["codemode", { code: 'return await tools.job_progress({ id: "worker", percent: 50 })' }],
        ],
        done: () => "reported",
      };
    case "names":
      return {
        calls: [
          ["job_start", { command: gated("go-names", "x"), name: "srv" }],
          ["job_start", { command: "echo again", name: "srv" }],
          ["omfp_call", { method: "jobs.kill", params: { jobId: "srv" } }],
          ["job_wait", { ids: ["srv"] }],
        ],
        done: ([, second, , wait]) => `names: second=${text(second)} | wait=${text(wait)}`,
      };
    case "uri":
      return {
        calls: [
          [
            "job_start",
            {
              command: `echo first; echo second; echo third; ${gated("go-uri", "fourth")}`,
              name: "lister",
              ready: { log: "^third$" },
            },
          ],
          ["read", { path: "job://" }],
          ["read", { path: "job://lister" }],
          ["read", { path: "job://lister", offset: 8, limit: 2 }],
          ["write", { path: "job://lister", content: "x" }],
          ["grep", { pattern: "x", path: "job://lister" }],
          ["read", { path: "job://nope" }],
        ],
        done: () => "uri done",
      };
    default:
      return { calls: [], done: () => `unscripted: ${prompt}` };
  }
}

const reply: FauxResponseFactory = (context) => {
  const messages = context.messages;
  const last = messages.at(-1);
  if (last?.role === "user" && text(last).startsWith("Background job")) {
    return fauxAssistantMessage(`heard: ${text(last).split("\n").join(" | ")}`);
  }
  const prompt = text(messages.find((message) => message.role === "user"));
  const results = messages.filter((message) => message.role === "toolResult");
  const { calls, done } = steps(prompt);
  const next = calls[results.length];
  if (next !== undefined) return call(next[0], next[1], `call_${results.length + 1}`);
  return fauxAssistantMessage(done(results));
};

export default { responses: Array.from({ length: 200 }, () => reply) } satisfies FauxScript;
