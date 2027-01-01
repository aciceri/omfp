/**
 * The thread host (#396): a supervised worker holding one pi agent session. Its `init` creates the session from the
 * `ThreadInit`, sends the session's `history` as a `thread.event` notice, then streams the session's events the UI
 * reads, as `{ kind: "pi", event }` (`pi/adapter.ts`), as further notices; it answers `ThreadReady`. The kernel owns the
 * thread's `process` events. The thread features (`pi/features/index.ts`) get a `ThreadHostContext`: their extension
 * parts run in the session's inline extension, their `attach` once the session exists, before `init` answers.
 *
 * The host answers the conversation (`agent/conversation.ts`) with pi: `say` answers once pi accepted the prompt (it
 * started a run, queued it, or handled it as a command), not when the run ends; a prompt pi refuses fails the call,
 * and a prompt that fails after it was accepted shows as a failed assistant reply. The agent's turns, model requests
 * and tool calls are spans (`telemetry/agent.ts`).
 */

import type { AgentSession } from "@earendil-works/pi-coding-agent";
import type { ThreadEvent } from "@omfp/core";
import { Conversation, type Said, type Taken, type Withdrawn } from "../agent/conversation.ts";
import { readyWithOperations } from "../agent/offer.ts";
import { Voice } from "../agent/operations.ts";
import { serve } from "../capability.ts";
import {
  type KernelCall,
  KernelMethodsForThreads,
  type ThreadEventNotice,
  type ThreadInit,
  ThreadNotices,
  type ThreadReady,
} from "../contracts.ts";
import { extensionErrorEvent, historyEvent, piEvent, promptFailureEvent } from "../pi/adapter.ts";
import type { ThreadHostContext } from "../pi/feature.ts";
import { THREAD_FEATURES } from "../pi/features/index.ts";
import { models, requireUsableModel } from "../pi/features/models.ts";
import { noteQueued, queueLiteralSteer, stop } from "../pi/features/session-ops.ts";
import { answer } from "../pi/features/tools.ts";
import { bindThreadSession, createThreadSession } from "../pi/session.ts";
import { recordVoiceLog } from "../pi/voice-log.ts";
import { RpcFailure } from "../rpc.ts";
import { onDrain, serveHost } from "../supervisor.ts";
import { AgentTelemetry } from "../telemetry/agent.ts";

/** Error code of a prompt pi refused (busy without `behavior`, no model, no credentials). */
const PROMPT_REFUSED = "omp_error";

serveHost<ThreadInit>(async (endpoint, init): Promise<ThreadReady> => {
  // pi falls back to `PI_CODING_AGENT_DIR` wherever `agentDir` is not passed (its MCP credentials and their refresh
  // locks among them): the thread's own agent directory, the one the kernel's MCP client reads too (DMN-1275).
  process.env.PI_CODING_AGENT_DIR = init.agentDir;
  const send = (event: ThreadEventNotice) => endpoint.notify(ThreadNotices.event, event);
  let current: AgentSession | undefined;
  let stopping: Promise<Withdrawn> | undefined;
  const telemetry = new AgentTelemetry(
    init,
    () => (current?.model === undefined ? undefined : { provider: current.model.provider, id: current.model.id }),
    () => current?.messages ?? [],
  );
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
    isStopping: () => stopping !== undefined,
    telemetry,
  };
  const { session, ready } = await createThreadSession(host, THREAD_FEATURES);
  current = session;
  send(historyEvent(ready, session.messages));
  session.subscribe((event) => {
    telemetry.event(event);
    const forwarded = piEvent(event);
    if (forwarded !== undefined) send(forwarded);
  });
  // Restore (or block) the model before session_start hooks could send context to a fallback model.
  await models.attach?.(host);
  await bindThreadSession(session, (error) => send(extensionErrorEvent(error)));
  for (const feature of THREAD_FEATURES) {
    if (feature !== models) await feature.attach?.(host);
  }
  serve(endpoint, Conversation, {
    say: async (said) => {
      if (stopping) {
        throw new RpcFailure(
          "conflict",
          "This thread is stopping. Nothing was sent. Wait for it to stop and try again.",
        );
      }
      requireUsableModel(host);
      return say(session, said, send, telemetry);
    },
    stop: async () => {
      if (stopping) {
        await stopping;
        return { soon: [], after: [] };
      }
      stopping = stop(session);
      try {
        return await stopping;
      } finally {
        stopping = undefined;
      }
    },
    answer: async (answered) => answer(host, answered),
  });
  // Accept every finalized call into this worker before waiting for pi to settle. The drain can then persist
  // the whole queue after aborting the current run, without needing any more requests from the user host.
  let voiceLogs = Promise.resolve();
  serve(endpoint, Voice, {
    recordVoiceLog: ({ turns }) => {
      const write = voiceLogs.then(() => recordVoiceLog(session, turns));
      // A failed append must not poison subsequent calls; its own caller still receives the failure.
      voiceLogs = write.then(
        () => undefined,
        () => undefined,
      );
      return write;
    },
  });
  // A stopped thread (stop, archive, delete, restart) ends its commands first: their processes outlive the worker.
  // A turn the stop cuts then ends, interrupted, so the drain's last export has it. Voice logs already received
  // by this worker can now append to the settled session before it goes. Disposing the model runtime waits for an
  // OAuth refresh in progress to save its rotated token, which terminating the worker would otherwise lose.
  onDrain(endpoint, async () => {
    session.abortBash();
    await session.abort();
    await voiceLogs;
    await session.modelRuntime.dispose();
    telemetry.interrupt();
  });
  return readyWithOperations(endpoint, ready, true);
});

/** How pi takes up a message meant for a turn that runs: its steering queue, or its follow-ups. */
const QUEUE = { soon: "steer", after: "followUp" } as const;

/** A conversation's `say` with pi: starts what was said without waiting for its run; answers once pi accepted it. */
function say(session: AgentSession, said: Said, send: (event: ThreadEvent) => void, telemetry: AgentTelemetry) {
  const accepted: Taken = { promptId: crypto.randomUUID() };
  const images = said.images === undefined ? undefined : [...said.images];
  if (said.when === "into-turn") {
    // The kernel's view may lag. Check pi and enqueue without yielding, so this cannot start a turn after settlement.
    if (!session.isStreaming) throw new RpcFailure("conflict", "thread is not running");
    return queueLiteralSteer(session, said.text, images).then(() => accepted);
  }
  const behavior = said.when === "alone" ? undefined : QUEUE[said.when];
  const answer = Promise.withResolvers<Taken>();
  let started = false;
  telemetry
    .prompt(said.text, () =>
      session.prompt(said.text, {
        source: "rpc",
        ...(images === undefined ? {} : { images }),
        ...(behavior === undefined ? {} : { streamingBehavior: behavior }),
        preflightResult: (disposition) => {
          started = true;
          // pi's queue keeps texts only: a queue edit gives the message its images back.
          if (disposition === "queued" && behavior !== undefined) {
            noteQueued(session, behavior === "steer" ? "steering" : "followUp", images);
          }
          answer.resolve(disposition === "handled" ? { ...accepted, handled: true } : accepted);
        },
      }),
    )
    // A command runs no turn: nothing settles it.
    .then(() => telemetry.promptDone(session.isStreaming))
    .catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      // A prompt refused while another runs leaves that run's turn alone: what counts is whether pi still streams.
      telemetry.promptFailed(message, session.isStreaming);
      if (started) send(promptFailureEvent(message));
      else answer.reject(new RpcFailure(PROMPT_REFUSED, message));
    });
  return answer.promise;
}
