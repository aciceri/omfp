/**
 * A thread host for the kernel tests and the client transport suite: it implements the thread side of `contracts.ts`
 * and the conversation (`agent/conversation.ts`) without pi. At `init` it sends a `history` event (an empty transcript, so the thread's state has a session). Each
 * prompt is accepted at once, then answered with a scripted run of pi events: `agent_start`, the user message, an
 * assistant message (`message_start`/`message_end`) and `agent_settled`. The assistant says `echo: <text>`, except:
 *
 * - `crash`: the host throws at its top level right after accepting, as a crashing worker does;
 * - `refuse`: the host refuses the prompt with `omp_error`;
 * - `hang`: the run starts (`agent_start`, the user message) and never settles, as a turn under way: until a `stop`,
 *   what is said `alone` is refused and what is said for the turn waits, as the conversation's rules have it;
 * - `fail silently`: the reply is an empty assistant message that failed (`stopReason: "error"`), as a provider error
 *   before any text;
 * - `eval <code>`: the host runs `<code>` through the kernel's `kernel.workspace_eval` and says its output;
 * - `call <method> <JSON params>`: the host calls the protocol method through `kernel.call` and says its result as
 *   JSON, or `error <code>: <message>` followed by ` <details as JSON>` when the failure has details;
 * - `max depth`: the host says `max depth: <n>`, the `maxDepth` of its init (AGT-411);
 * - `host settings`: the host says `host settings: <JSON>`, the `maxDepth`, `codemode`, `compaction`, `retry` and
 *   `queue` of its init (AGT-411, AGT-412, AGT-434, AGT-435, DMN-1361);
 * - `host tools`: the host says `host tools: <JSON>`, the `tools` of its init, `null` without (AGT-503).
 *
 * A host whose model id is `fail-init` fails its `init`, as a thread whose agent cannot start; `fail-init-released`
 * fails it once a file `.release-init` exists in its folder (a test does what it must while the start is pending).
 */

import type { PiEvent, ThreadEvent } from "@omfp/core";
import { Conversation, type Said } from "../../src/agent/conversation.ts";
import { readyWithOperations } from "../../src/agent/offer.ts";
import { Jobs, Sessions, Voice } from "../../src/agent/operations.ts";
import { serve } from "../../src/capability.ts";
import {
  type EvalResult,
  type KernelCall,
  KernelMethodsForThreads,
  type ThreadInit,
  ThreadNotices,
  type ThreadReady,
} from "../../src/contracts.ts";
import { JOB_MESSAGE } from "../../src/features/jobs/contract.ts";
import { sessionHistory } from "../../src/pi/history.ts";
import { RpcFailure } from "../../src/rpc.ts";
import { serveHost } from "../../src/supervisor.ts";

let prompts = 0;
/** `ThreadInit.maxDepth` of this start. */
let maxDepth = 0;
/** The `agents` settings of this start's init. */
let hostSettings: Pick<ThreadInit, "maxDepth" | "codemode" | "compaction" | "retry" | "queue"> | undefined;
/** The tool list of this start's init. */
let hostTools: string[] | null = null;

const endpoint = serveHost<ThreadInit>(async (endpoint, init): Promise<ThreadReady> => {
  maxDepth = init.maxDepth;
  const { codemode, compaction, retry, queue } = init;
  hostSettings = { maxDepth: init.maxDepth, codemode, compaction, retry, queue };
  hostTools = init.tools ?? null;
  if ("id" in init.model && init.model.id === "fail-init") throw new Error("the fake cannot start this model");
  if ("id" in init.model && init.model.id === "fail-init-released") {
    const release = `${init.cwd}/.release-init`;
    while (!(await Bun.file(release).exists())) await Bun.sleep(10);
    throw new Error("the fake cannot start this model");
  }
  // The image compatibility test needs the same persisted history before and after the host starts.
  if ("id" in init.model && init.model.id === "resume-history") {
    const history = await sessionHistory(init.sessionDir);
    if (history !== undefined) {
      endpoint.notify(ThreadNotices.event, history);
      return readyWithOperations(endpoint, {
        sessionId: history.session.session_id,
        sessionFile: history.session.session_file ?? "",
        resumed: true,
      });
    }
  }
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
  return readyWithOperations(endpoint, ready);
});

function pi(event: PiEvent): void {
  const notice: ThreadEvent = { kind: "pi", event };
  endpoint.notify(ThreadNotices.event, notice);
}

/** What the fake agent says to `text`. */
async function reply(text: string): Promise<string> {
  if (text.startsWith("eval ")) {
    const result = (await endpoint.call(KernelMethodsForThreads.eval, { code: text.slice(5) })) as EvalResult;
    return result.output;
  }
  const raw = /^raw (kernel\.call|kernel\.workspace_eval) (.*)$/s.exec(text);
  const call = /^call (\S+) (.*)$/s.exec(text);
  if (call || raw) {
    try {
      if (raw) return JSON.stringify(await endpoint.call(raw[1] ?? "", JSON.parse(raw[2] ?? "null")));
      const request: KernelCall = { method: call?.[1] ?? "", params: JSON.parse(call?.[2] ?? "null") };
      return JSON.stringify(await endpoint.call(KernelMethodsForThreads.call, request));
    } catch (error) {
      if (!(error instanceof RpcFailure)) return String(error);
      const details = error.details === undefined ? "" : ` ${JSON.stringify(error.details)}`;
      return `error ${error.code}: ${error.message}${details}`;
    }
  }
  if (text === "max depth") return `max depth: ${maxDepth}`;
  if (text === "host settings") return `host settings: ${JSON.stringify(hostSettings)}`;
  if (text === "host tools") return `host tools: ${JSON.stringify(hostTools)}`;
  return `echo: ${text}`;
}

async function run(text: string): Promise<void> {
  const said = await reply(text);
  const user = { role: "user" as const, content: [{ type: "text" as const, text }], timestamp: 1 };
  const assistant =
    text === "fail silently"
      ? {
          role: "assistant" as const,
          content: [],
          stopReason: "error" as const,
          errorMessage: "provider exploded",
          timestamp: 2,
        }
      : {
          role: "assistant" as const,
          content: [{ type: "text" as const, text: said }],
          stopReason: "stop" as const,
          timestamp: 2,
        };
  pi({ type: "agent_start" });
  pi({ type: "message_start", message: user });
  pi({ type: "message_end", message: user });
  pi({ type: "message_start", message: { ...assistant, content: [] } });
  pi({ type: "message_end", message: assistant });
  pi({ type: "agent_settled", aborted: false });
}

serve(endpoint, Voice, { recordVoiceLog: () => null });
// Exercise the title policy's allocation and disposal without calling a model.
serve(endpoint, { title: Sessions.title }, { title: () => ({ title: null }) });
// Make real delivery observable to the reaper test, including its job identity.
serve(
  endpoint,
  { ended: Jobs.ended },
  {
    ended: ({ jobId }) => {
      pi({
        type: "message_end",
        message: {
          role: "custom",
          customType: JOB_MESSAGE,
          display: true,
          content: `job ended ${jobId}`,
          details: { jobId },
          timestamp: 3,
        },
      });
      return null;
    },
  },
);
/** Whether a `hang` is under way: the fake's turn that stays open, until a `stop`. */
let running = false;
/** What was said for that turn, as a `stop` gives it back. */
const waiting: Record<"soon" | "after", { text: string }[]> = { soon: [], after: [] };

/** The fake agent's turn of the conversation: what it says to `text`, or the failure `text` asks for. */
async function say({ text, when }: Said) {
  if (when === "into-turn" && !running) throw new RpcFailure("conflict", "thread is not running");
  if (running && when === "alone") throw new RpcFailure("omp_error", "the fake is in a turn");
  prompts++;
  if (running) {
    waiting[when === "after" ? "after" : "soon"].push({ text });
    return { promptId: `prompt-${prompts}` };
  }
  if (text === "refuse") throw new RpcFailure("omp_error", "the fake refuses this prompt");
  if (text === "crash") {
    setTimeout(() => {
      throw new Error("the fake thread host crashed");
    }, 0);
  } else if (text === "hang") {
    running = true;
    setTimeout(() => {
      const user = { role: "user" as const, content: [{ type: "text" as const, text }], timestamp: 1 };
      pi({ type: "agent_start" });
      pi({ type: "message_start", message: user });
      pi({ type: "message_end", message: user });
    }, 0);
  } else {
    setTimeout(() => void run(text), 0);
  }
  return { promptId: `prompt-${prompts}` };
}

serve(endpoint, Conversation, {
  say,
  stop: async () => {
    if (running) pi({ type: "agent_settled", aborted: true });
    running = false;
    return { soon: waiting.soon.splice(0), after: waiting.after.splice(0) };
  },
  answer: async () => null,
});

// A call that stays in flight until `test.release`, as a long `thread.bash` does.
let held = Promise.withResolvers<null>();
endpoint.handle("test.hold", () => held.promise);
endpoint.handle("test.release", () => {
  held.resolve(null);
  held = Promise.withResolvers<null>();
  return null;
});
