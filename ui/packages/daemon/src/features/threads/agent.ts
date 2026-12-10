/**
 * The methods acting on a thread's agent beyond prompting (`../threads.ts`): `thread.steer` / `thread.follow_up` (a
 * message for the running turn or after it; a plain prompt when the agent is idle, except PRT-622), `thread.queue.remove` /
 * `thread.queue.promote` (a queued message taken out, a follow-up made a steer), `thread.abort` (answers the queued
 * messages it took back, UI-063), `thread.compact`, `thread.tree`, `thread.navigate`, `thread.label`, `thread.bash`,
 * `thread.commands`, `thread.session`, `thread.restart` and `thread.resume`, answered by the thread host's session
 * operations (`pi/features/session-ops.ts`). Each starts the thread's host when needed, except `thread.commands`
 * and `thread.session`, which answer what the thread shows while its host does not run.
 */

import type { ThreadSession } from "@omfp/protocol";
import type { CallContext, KernelContext } from "../../kernel/context.ts";
import { Params } from "../../kernel/errors.ts";
import { LONG_CALL_DEADLINE_MS, type ThreadRuntime } from "../../kernel/threads.ts";
import { BASH_CALL_DEADLINE_MS, type SessionFacts, SessionOps } from "../../pi/features/session-ops/api.ts";
import { RpcFailure } from "../../rpc.ts";
import { approvalMode } from "../approvals.ts";
import { modelDeclarationsReady } from "../auth/models.ts";
import { admitMessage, checkSender, promptImages, userBashAllowed } from "../threads.ts";
import { resume } from "./interrupted.ts";
import { callingThread } from "./manage.ts";

export function installAgentMethods(k: KernelContext): void {
  const threadOf = (method: string, raw: unknown): [ThreadRuntime, Params] => {
    const params = new Params(method, raw);
    return [k.threads.require(params.string("threadId")), params];
  };
  const queue = (behavior: "steer" | "followUp") => async (raw: unknown, call: CallContext) => {
    const [thread, params] = threadOf(behavior === "steer" ? "thread.steer" : "thread.follow_up", raw);
    checkSender(k, thread, call);
    const text = params.string("text");
    const images = promptImages(params);
    const onlyWhileRunning = behavior === "steer" && params.optionalBoolean("onlyWhileRunning") === true;
    if (onlyWhileRunning && thread.hostState !== "running") throw new RpcFailure("conflict", "thread is not running");
    await thread.prompt({
      text,
      ...(images === undefined ? {} : { images }),
      behavior,
      ...(onlyWhileRunning ? { onlyWhileRunning } : {}),
    });
    admitMessage(k, thread, text, call);
    return {};
  };
  k.methods.define("thread.steer", queue("steer"));
  k.methods.define("thread.follow_up", queue("followUp"));
  k.methods.define("thread.abort", async (raw) => {
    const [thread] = threadOf("thread.abort", raw);
    return await thread.call(SessionOps.abort, null, LONG_CALL_DEADLINE_MS);
  });
  k.methods.define("thread.queue.remove", async (raw) => {
    const [thread, params] = threadOf("thread.queue.remove", raw);
    const queue = params.optionalString("queue") ?? "followUp";
    if (queue !== "steering" && queue !== "followUp") throw params.invalid("`queue` must be `steering` or `followUp`");
    return await thread.call(SessionOps.queueRemove, { message: params.string("message"), queue });
  });
  k.methods.define("thread.queue.promote", async (raw) => {
    const [thread, params] = threadOf("thread.queue.promote", raw);
    return await thread.call(SessionOps.queuePromote, { message: params.string("message"), queue: "followUp" });
  });
  k.methods.define("thread.compact", async (raw) => {
    const [thread, params] = threadOf("thread.compact", raw);
    const instructions = params.optionalString("instructions")?.trim();
    return await thread.call(
      SessionOps.compact,
      instructions === undefined || instructions === "" ? {} : { instructions },
      LONG_CALL_DEADLINE_MS,
    );
  });
  k.methods.define("thread.tree", async (raw) => {
    const [thread] = threadOf("thread.tree", raw);
    return await thread.call(SessionOps.tree, null);
  });
  k.methods.define("thread.navigate", async (raw) => {
    const [thread, params] = threadOf("thread.navigate", raw);
    const summarize = params.optionalBoolean("summarize");
    const instructions = params.optionalString("instructions");
    // With `summarize`, the branch left is summarized by the model first.
    return await thread.call(
      SessionOps.navigate,
      {
        entryId: params.string("entryId"),
        ...(summarize === undefined ? {} : { summarize }),
        ...(instructions === undefined ? {} : { instructions }),
      },
      LONG_CALL_DEADLINE_MS,
    );
  });
  k.methods.define("thread.label", async (raw) => {
    const [thread, params] = threadOf("thread.label", raw);
    const label = params.optionalString("label");
    await thread.call(SessionOps.label, {
      entryId: params.string("entryId"),
      ...(label === undefined ? {} : { label }),
    });
    return {};
  });
  k.methods.define("thread.bash", async (raw, call) => {
    const [thread, params] = threadOf("thread.bash", raw);
    checkSender(k, thread, call);
    if (!userBashAllowed(thread)) {
      throw new RpcFailure("unauthorized", `thread ${thread.id} has no \`bash\` in its tools: it runs no command`);
    }
    const excludeFromContext = params.optionalBoolean("excludeFromContext") ?? false;
    const command = params.string("command");
    return await thread.call(SessionOps.bash, { command, excludeFromContext }, BASH_CALL_DEADLINE_MS);
  });
  k.methods.define("thread.commands", async (raw) => {
    const [thread] = threadOf("thread.commands", raw);
    if (thread.hostState !== "running") return { commands: thread.state.commands };
    return await thread.call(SessionOps.commands, null);
  });
  k.methods.define("thread.session", async (raw): Promise<ThreadSession> => {
    const [thread] = threadOf("thread.session", raw);
    return { ...(await session(thread)), approvalMode: approvalMode(k, thread.id) };
  });
  k.methods.define("thread.restart", async (raw, call) => {
    const [thread] = threadOf("thread.restart", raw);
    await modelDeclarationsReady(k, call.principal);
    const restart = async () => {
      thread.stop();
      await thread.start();
    };
    if (callingThread(call) !== thread.id) {
      await restart();
      return {};
    }
    // The agent restarts its own host: once its turn settled, so this call's answer reaches it (DMN-1078).
    void thread
      .settledTurn()
      .then(() => (k.threads.get(thread.id) === thread ? restart() : undefined))
      .catch((error: unknown) => k.log(`cannot restart thread ${thread.id}: ${String(error)}`));
    return {};
  });
  k.methods.define("thread.resume", async (raw) => {
    const [thread] = threadOf("thread.resume", raw);
    const { promptId } = await resume(k, thread);
    return { agentInvoked: true, promptId };
  });
}

/** `thread.session`: the thread's facts, with the session's own (model, usage) while its host runs (DMN-1067). */
async function session(thread: ThreadRuntime): Promise<ThreadSession> {
  const state = thread.state;
  const facts =
    thread.hostState === "running" ? ((await thread.call(SessionOps.facts, null)) as SessionFacts) : undefined;
  const sessionId = facts?.sessionId ?? state.session?.session_id;
  const sessionFile = facts?.sessionFile ?? state.session?.session_file;
  return {
    threadId: thread.id,
    workspaceId: thread.row.workspaceId,
    cwd: thread.workspace.path,
    sessionDir: thread.sessionDir,
    process: state.process,
    settled: state.settled,
    // A pending dialog or an `omfp_card` call waiting for its answer, as the summary says (DMN-911).
    needsAttention: thread.needsAttention,
    // pi has no per-session folder roots: the workspace folder only.
    roots: [thread.workspace.path],
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(sessionFile === undefined || sessionFile === null || sessionFile === "" ? {} : { sessionFile }),
    ...(facts === undefined
      ? {}
      : {
          messageCount: facts.messageCount,
          ...(facts.model === null ? {} : { model: facts.model }),
          thinkingLevel: facts.thinkingLevel,
          usage: facts.usage,
        }),
  };
}
