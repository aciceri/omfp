/**
 * A thread host for the kernel tests and the client transport suite: it implements the thread side of `contracts.ts`
 * without pi. At `init` it sends a `history` event (an empty transcript, so the thread's state has a session). Each
 * prompt is accepted at once, then answered with a scripted omp-shaped run: `agent_start`, the user message, an
 * assistant message (`message_start`/`message_end`) and `session_settled`. The assistant says `echo: <text>`, except:
 *
 * - `crash`: the host throws at its top level right after accepting, as a crashing worker does;
 * - `refuse`: the host refuses the prompt with `omp_error`;
 * - `eval <code>`: the host runs `<code>` through the kernel's `kernel.workspace_eval` and says its output.
 *
 * A host whose model id is `fail-init` fails its `init`, as a thread whose agent cannot start.
 */

import type { JsonValue, ThreadEvent } from "@omfp/core";
import {
  type EvalResult,
  KernelMethodsForThreads,
  type PromptAccepted,
  type PromptParams,
  type ThreadInit,
  ThreadMethods,
  ThreadNotices,
  type ThreadReady,
} from "../../src/contracts.ts";
import { RpcFailure } from "../../src/rpc.ts";
import { serveHost } from "../../src/supervisor.ts";

let prompts = 0;

const endpoint = serveHost<ThreadInit>((endpoint, init): ThreadReady => {
  if ("id" in init.model && init.model.id === "fail-init") throw new Error("the fake cannot start this model");
  const ready: ThreadReady = {
    sessionId: `fake-${init.threadId}`,
    sessionFile: `${init.sessionDir}/fake.jsonl`,
    resumed: false,
  };
  const history: ThreadEvent = {
    kind: "history",
    session: { session_id: ready.sessionId, session_file: ready.sessionFile, resumed: ready.resumed },
    messages: [],
  };
  endpoint.notify(ThreadNotices.event, history);
  return ready;
});

function omp(frame: JsonValue): void {
  const event: ThreadEvent = { kind: "omp", frame };
  endpoint.notify(ThreadNotices.event, event);
}

async function run(text: string): Promise<void> {
  let reply = `echo: ${text}`;
  if (text.startsWith("eval ")) {
    const result = (await endpoint.call(KernelMethodsForThreads.eval, { code: text.slice(5) })) as EvalResult;
    reply = result.output;
  }
  const user = { role: "user", content: [{ type: "text", text }], timestamp: 1 };
  const assistant = { role: "assistant", content: [{ type: "text", text: reply }], stopReason: "stop", timestamp: 2 };
  omp({ type: "agent_start" });
  omp({ type: "message_start", message: user });
  omp({ type: "message_end", message: user });
  omp({ type: "message_start", message: { ...assistant, content: [] } });
  omp({ type: "message_end", message: assistant });
  omp({ type: "session_settled" });
}

endpoint.handle(ThreadMethods.prompt, (params): PromptAccepted => {
  const { text } = params as PromptParams;
  prompts++;
  if (text === "refuse") throw new RpcFailure("omp_error", "the fake refuses this prompt");
  if (text === "crash") {
    setTimeout(() => {
      throw new Error("the fake thread host crashed");
    }, 0);
  } else {
    setTimeout(() => void run(text), 0);
  }
  return { promptId: `prompt-${prompts}` };
});

endpoint.handle(ThreadMethods.abort, () => null);
