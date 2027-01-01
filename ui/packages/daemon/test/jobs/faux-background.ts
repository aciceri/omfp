/**
 * A scripted model for the background-job tests. The prompt `wait` starts a job gated on the file `go-wait` and waits
 * for it (`job_wait`), then says `waited: <result>`; the prompt `wake` starts a job gated on `go-wake` and says
 * `started`; the prompt `inspect` starts a job that never ends by itself, reads it (`jobs.output` through
 * `omfp_call`), kills it (`jobs.kill`) and says `inspected: <what it read>`; a job's result arriving as a message gets
 * `woken: <its first line>`; `fast` starts a job that ends at once, reads it until it ended and then waits for it;
 * `later` starts a job gated on `go-later` and `collect` (after a restart of the host) waits without naming it. Every
 * turn answers from the transcript, so the script never runs out.
 */

import { type FauxResponseFactory, fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import type { FauxScript } from "../../src/pi/faux.ts";

/** A command that runs until the test creates `file` in the workspace folder, then prints `text`. */
export function gated(file: string, text: string): string {
  return `while [ ! -e ${file} ]; do sleep 0.02; done; echo ${text}`;
}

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

/** The `omfp_call` arguments reading job `jobId`. */
function output(jobId: string) {
  return { method: "jobs.output", params: { jobId } };
}

const reply: FauxResponseFactory = (context) => {
  const messages = context.messages;
  const last = messages.at(-1);
  const prompt = [...messages]
    .reverse()
    .find((message) => message.role === "user" && !textOf(message.content).startsWith("Background job"));
  const asked = textOf(prompt?.content);
  if (last?.role === "toolResult") {
    if (last.toolName === "job_wait") return fauxAssistantMessage(`waited: ${textOf(last.content)}`);
    if (asked === "wait") {
      return fauxAssistantMessage([fauxToolCall("job_wait", {}, { id: "call_job_wait" })], { stopReason: "toolUse" });
    }
    if (asked === "fast") {
      // Reads the job until it ended, then waits: an end that came before `job_wait` is its to hand over.
      const started = messages.find((message) => message.role === "toolResult" && message.toolName === "job_start");
      const id = /job (\S+)\./.exec(textOf(started?.content))?.[1] ?? "";
      if (last.toolName === "omfp_call" && !textOf(last.content).includes('"state": "running"')) {
        return fauxAssistantMessage([fauxToolCall("job_wait", {}, { id: "call_fast_wait" })], {
          stopReason: "toolUse",
        });
      }
      return fauxAssistantMessage([fauxToolCall("omfp_call", output(id), { id: `call_poll_${messages.length}` })], {
        stopReason: "toolUse",
      });
    }
    if (asked === "abort-ended") {
      // Polls until the short background job has ended (so its completion is held while this turn streams),
      // then blocks in bash until `thread.abort` interrupts the turn.
      const started = messages.find((message) => message.role === "toolResult" && message.toolName === "job_start");
      const id = /job (\S+)\./.exec(textOf(started?.content))?.[1] ?? "";
      if (last.toolName === "omfp_call" && !textOf(last.content).includes('"state": "running"')) {
        return fauxAssistantMessage(
          [fauxToolCall("bash", { command: gated("go-hold-abort", "never") }, { id: "call_hold_abort" })],
          { stopReason: "toolUse" },
        );
      }
      return fauxAssistantMessage([fauxToolCall("omfp_call", output(id), { id: `call_poll_${messages.length}` })], {
        stopReason: "toolUse",
      });
    }
    if (asked === "inspect") {
      const started = messages.find((message) => message.role === "toolResult" && message.toolName === "job_start");
      const id = /job (\S+)\./.exec(textOf(started?.content))?.[1] ?? "";
      if (last.toolName === "job_start") {
        return fauxAssistantMessage([fauxToolCall("omfp_call", output(id), { id: "call_output" })], {
          stopReason: "toolUse",
        });
      }
      if (last.toolCallId === "call_output") {
        const kill = { method: "jobs.kill", params: { jobId: id } };
        return fauxAssistantMessage([fauxToolCall("omfp_call", kill, { id: "call_kill" })], { stopReason: "toolUse" });
      }
      const read = messages.find((message) => message.role === "toolResult" && message.toolCallId === "call_output");
      return fauxAssistantMessage(`inspected: ${textOf(read?.content)}`);
    }
    return fauxAssistantMessage("started");
  }
  const said = textOf(last?.content);
  if (said.startsWith("Background job")) return fauxAssistantMessage(`woken: ${said.split("\n")[0]}`);
  // After a restart of the thread's host: waits for the jobs of the thread without naming them.
  if (asked === "collect") {
    return fauxAssistantMessage([fauxToolCall("job_wait", {}, { id: "call_collect" })], { stopReason: "toolUse" });
  }
  const command =
    asked === "wait"
      ? gated("go-wait", "waited-out")
      : asked === "fast"
        ? "echo fast-out"
        : asked === "abort-ended"
          ? "echo done-before-abort"
          : asked === "later"
            ? gated("go-later", "later-out")
            : asked === "inspect"
              ? `echo ready; ${gated("go-never", "never")}`
              : gated("go-wake", "late");
  return fauxAssistantMessage(
    [fauxText("Starting it."), fauxToolCall("job_start", { command, name: asked }, { id: `call_${asked}` })],
    { stopReason: "toolUse" },
  );
};

export default { responses: Array.from({ length: 64 }, () => reply) } satisfies FauxScript;
