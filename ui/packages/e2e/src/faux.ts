/**
 * The journeys' scripted model (pi-ai's faux provider, loaded inside each thread host). The prompt picks the reply:
 * - `read <path>`: calls pi's `read` tool on the path;
 * - `ask`: calls `ask` with a one-question form (`color`: red or blue);
 * - `card`: calls `omfp_card` with a small component (`card-hello`);
 * - `job <command>`: starts `<command>` as a background job (`job_start`);
 * - `task <text>`: delegates `<text>` to one subagent, `Helper`, a child thread running this same model; its result
 *   comes back as a message starting with "Subagent `Helper`", answered `you said …`;
 * - `slow <path>`: answers `slow done` only once the file `<path>` exists (a gate the journey opens);
 * - `work <path>`: thinks, then calls `read` on `<path>`, on a file that is not there and on `<path>` again, saying
 *   nothing between them;
 * - anything else: `you said <prompt>`.
 * A tool's result is answered `<tool> done: <its text>`.
 */

import { existsSync, watch } from "node:fs";
import { basename, dirname } from "node:path";
import {
  type FauxResponseFactory,
  fauxAssistantMessage,
  fauxText,
  fauxThinking,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import type { FauxScript } from "../../daemon/src/pi/faux.ts";

function text(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((block) => (block.type === "text" ? String(block.text) : "")).join("");
}

const CARD = `export default function Card() {
  return <p data-testid="card-hello">hello from a card</p>;
}
`;

/** Resolves once `path` exists. */
function gate(path: string): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  const watcher = watch(dirname(path), () => {
    if (existsSync(path)) {
      watcher.close();
      resolve();
    }
  });
  if (existsSync(path)) {
    watcher.close();
    resolve();
  }
  return promise;
}

function call(intro: string, name: string, args: Parameters<typeof fauxToolCall>[1]) {
  return fauxAssistantMessage([fauxText(intro), fauxToolCall(name, args, { id: `call_${name}_${Date.now()}` })], {
    stopReason: "toolUse",
  });
}

const reply: FauxResponseFactory = async (context) => {
  const last = context.messages.at(-1);
  if (last?.role === "toolResult") {
    return fauxAssistantMessage(
      `${last.toolName} ${last.isError ? "failed" : "done"}: ${text(last.content).slice(0, 300)}`,
    );
  }
  const prompt = last?.role === "user" ? text(last.content).trim() : "";
  const [verb = "", ...rest] = prompt.split(" ");
  const argument = rest.join(" ");
  if (verb === "read" && argument !== "") return call("Reading it.", "read", { path: argument });
  if (verb === "work" && argument !== "") {
    const read = (path: string, at: number) => fauxToolCall("read", { path }, { id: `call_work_${at}_${Date.now()}` });
    return fauxAssistantMessage(
      [
        fauxThinking("**Checking the notes**\n\nThey should be in one of these files."),
        ...[argument, "missing.md", argument].map(read),
      ],
      { stopReason: "toolUse" },
    );
  }
  if (prompt === "ask") {
    return call("Asking.", "ask", {
      html: '<form><fieldset><legend>Colour</legend><label><input type="radio" name="color" value="red" checked> Red</label><label><input type="radio" name="color" value="blue"> Blue</label></fieldset></form>',
    });
  }
  if (prompt === "card") return call("Drawing.", "omfp_card", { code: CARD, title: "Hello card" });
  if (verb === "job" && argument !== "") return call("Starting it.", "job_start", { command: argument });
  if (verb === "task" && argument !== "")
    return call("Delegating.", "task", { tasks: [{ task: argument, name: "Helper" }] });
  if (verb === "slow" && argument !== "") {
    await gate(argument);
    return fauxAssistantMessage(`slow done ${basename(argument)}`);
  }
  return fauxAssistantMessage(`you said ${prompt}`);
};

export default { responses: Array.from({ length: 256 }, () => reply) } satisfies FauxScript;
