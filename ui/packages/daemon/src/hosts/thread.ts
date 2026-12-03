/**
 * The thread host (#396): a supervised worker holding one pi agent session. Its `init` creates the session from the
 * `ThreadInit`, sends the session's `history` as a `thread.event` notice, then streams the session's events the UI
 * reads, as `{ kind: "pi", event }` (`pi/adapter.ts`), as further notices; it answers `ThreadReady`. The kernel owns the
 * thread's `process` events. The thread features (`pi/features/index.ts`) get a `ThreadHostContext`: their extension
 * parts run in the session's inline extension, their `attach` once the session exists, before `init` answers.
 *
 * `thread.prompt` answers once pi accepted the prompt (it started a run, queued it, or handled it as a command), not
 * when the run ends; a prompt pi refuses fails the call, and a prompt that fails after it was accepted shows as a
 * failed assistant reply.
 */

import type { AgentSession } from "@earendil-works/pi-coding-agent";
import type { ThreadEvent } from "@omfp/core";
import {
  type KernelCall,
  KernelMethodsForThreads,
  type PromptAccepted,
  type PromptParams,
  type ThreadEventNotice,
  type ThreadInit,
  ThreadMethods,
  ThreadNotices,
  type ThreadReady,
} from "../contracts.ts";
import { extensionErrorEvent, historyEvent, piEvent, promptFailureEvent } from "../pi/adapter.ts";
import type { ThreadHostContext } from "../pi/feature.ts";
import { THREAD_FEATURES } from "../pi/features/index.ts";
import { noteQueued } from "../pi/features/session-ops.ts";
import { bindThreadSession, createThreadSession } from "../pi/session.ts";
import { RpcFailure } from "../rpc.ts";
import { onDrain, serveHost } from "../supervisor.ts";

/** Error code of a prompt pi refused (busy without `behavior`, no model, no credentials). */
const PROMPT_REFUSED = "omp_error";

serveHost<ThreadInit>(async (endpoint, init): Promise<ThreadReady> => {
  const send = (event: ThreadEventNotice) => endpoint.notify(ThreadNotices.event, event);
  let current: AgentSession | undefined;
  const host: ThreadHostContext = {
    init,
    endpoint,
    emit: send,
    callKernel: (method, params) =>
      endpoint.call(KernelMethodsForThreads.call, { method, params } satisfies KernelCall),
    session: () => {
      if (current === undefined) throw new Error("the thread's pi session does not exist yet");
      return current;
    },
  };
  const { session, ready } = await createThreadSession(host, THREAD_FEATURES);
  current = session;
  send(historyEvent(ready, session.messages));
  session.subscribe((event) => {
    const forwarded = piEvent(event);
    if (forwarded !== undefined) send(forwarded);
  });
  await bindThreadSession(session, (error) => send(extensionErrorEvent(error)));
  for (const feature of THREAD_FEATURES) await feature.attach?.(host);
  endpoint.handle(ThreadMethods.prompt, (params) => prompt(session, params as PromptParams, send));
  endpoint.handle(ThreadMethods.abort, async () => {
    await session.abort();
    return null;
  });
  // A stopped thread (stop, archive, delete, restart) ends its commands first: their processes outlive the worker.
  onDrain(endpoint, async () => {
    session.abortBash();
    await session.abort();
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
      ...(params.images === undefined ? {} : { images: params.images }),
      ...(params.behavior === undefined ? {} : { streamingBehavior: params.behavior }),
      preflightResult: (disposition) => {
        started = true;
        // pi's queue keeps texts only: a queue edit gives the message its images back.
        if (disposition === "queued" && params.behavior !== undefined) {
          noteQueued(session, params.behavior === "steer" ? "steering" : "followUp", params.images);
        }
        answer.resolve(disposition === "handled" ? { ...accepted, handled: true } : accepted);
      },
    })
    .catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      if (started) send(promptFailureEvent(message));
      else answer.reject(new RpcFailure(PROMPT_REFUSED, message));
    });
  return answer.promise;
}
