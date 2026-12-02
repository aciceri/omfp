/**
 * The thread host (#396): a supervised worker holding one pi agent session. Its `init` creates the session from the
 * `ThreadInit`, sends the session's `history` as a `thread.event` notice, then streams every session event, adapted
 * for the `@omfp/core` reducer, as further notices; it answers `ThreadReady`. The kernel owns the thread's `process`
 * events. `omfp_eval` calls go to the kernel (`kernel.workspace_eval`).
 *
 * `thread.prompt` answers once pi accepted the prompt (it started a run, queued it, or handled it as a command), not
 * when the run ends; a prompt pi refuses fails the call, and a prompt that fails after it was accepted shows as a
 * failed assistant reply.
 */

import type { AgentSession } from "@earendil-works/pi-coding-agent";
import type { ThreadEvent } from "@omfp/core";
import {
  type EvalResult,
  KernelMethodsForThreads,
  type PromptAccepted,
  type PromptParams,
  type ThreadEventNotice,
  type ThreadInit,
  ThreadMethods,
  ThreadNotices,
  type ThreadReady,
} from "../contracts.ts";
import { EventAdapter, extensionErrorEvent, historyEvent, promptFailureEvent } from "../pi/adapter.ts";
import { bindThreadSession, createThreadSession } from "../pi/session.ts";
import { RpcFailure } from "../rpc.ts";
import { serveHost } from "../supervisor.ts";

/** Error code of a prompt pi refused (busy without `behavior`, no model, no credentials). */
const PROMPT_REFUSED = "omp_error";

serveHost<ThreadInit>(async (endpoint, init): Promise<ThreadReady> => {
  const send = (event: ThreadEventNotice) => endpoint.notify(ThreadNotices.event, event);
  const { session, ready } = await createThreadSession(init, {
    evaluate: async (params) => (await endpoint.call(KernelMethodsForThreads.eval, params)) as EvalResult,
  });
  send(historyEvent(ready, session.messages));
  const adapter = new EventAdapter();
  session.subscribe((event) => {
    const adapted = adapter.adapt(event);
    if (adapted !== undefined) send(adapted);
  });
  await bindThreadSession(session, (error) => send(extensionErrorEvent(error)));
  endpoint.handle(ThreadMethods.prompt, (params) => prompt(session, params as PromptParams, send));
  endpoint.handle(ThreadMethods.abort, async () => {
    await session.abort();
    return null;
  });
  return ready;
});

/** Starts `params` without waiting for its run; answers once pi accepted it. */
function prompt(session: AgentSession, params: PromptParams, send: (event: ThreadEvent) => void) {
  const accepted: PromptAccepted = { promptId: crypto.randomUUID() };
  const answer = Promise.withResolvers<PromptAccepted>();
  let started = false;
  session
    .prompt(params.text, {
      source: "rpc",
      ...(params.behavior === undefined ? {} : { streamingBehavior: params.behavior }),
      preflightResult: () => {
        started = true;
        answer.resolve(accepted);
      },
    })
    .catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      if (started) send(promptFailureEvent(message));
      else answer.reject(new RpcFailure(PROMPT_REFUSED, message));
    });
  return answer.promise;
}
