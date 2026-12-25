/**
 * Answers to what a thread's agent waits for (DMN-050..DMN-052, PRT-224): `interaction.respond` answers a pending
 * dialog (the `ask` tool's form, a pi extension's `ctx.ui` select/confirm/input/editor), `card.answer` a waiting
 * `omfp_card` call. Both go to the thread's host (`agent/operations.ts`), which holds the waiting promise: the first
 * answer wins there, later ones are `already_resolved`. The host emits `interaction_resolved` itself, in order with
 * the tool's own events. A dialog whose host is gone can no longer be answered: it is closed as cancelled.
 */

import { decode } from "@omfp/core";
import { response as dialogResponse } from "../agent/conversation.ts";
import type { KernelContext } from "../kernel/context.ts";
import { Params } from "../kernel/errors.ts";
import type { ThreadRuntime } from "../kernel/threads.ts";
import { RpcFailure } from "../rpc.ts";
import type { CardAnswerToHost, InteractionAnswer } from "./agents/contract.ts";

export function install(k: KernelContext): void {
  k.methods.define("interaction.respond", async (raw, call) => {
    // Dialogs ask the user, approvals among them: an agent never answers one, on its thread or another (DMN-956).
    if (call.principal.kind === "agent") {
      throw new RpcFailure("unauthorized", "an agent cannot answer a dialog: it waits for the user");
    }
    const params = new Params("interaction.respond", raw);
    const thread = k.threads.require(params.string("threadId"));
    const interactionId = params.string("interactionId");
    const response = decode.decodeOrUndefined(dialogResponse, params.raw("response"));
    if (response === undefined) {
      throw params.invalid(
        "`response` must be an object: `{ value }`, `{ confirmed }`, `{ cancelled: true }`, `{ answers }` or `{ data }`",
      );
    }
    if (!thread.state.interactions.some((request) => request.id === interactionId)) {
      throw new RpcFailure("already_resolved", `interaction ${interactionId} is not pending on thread ${thread.id}`);
    }
    if (thread.hostState !== "running") {
      thread.push({ kind: "interaction_cancelled", id: interactionId });
      throw gone(thread);
    }
    const answer: InteractionAnswer = {
      interactionId,
      response,
      resolution: { by: "client", client: call.client },
    };
    if (thread.row.harness && call.principal.kind !== "window")
      throw new RpcFailure(
        "unauthorized",
        "A native approval requires a connected window. No decision was made. Answer from the thread.",
      );
    if (!thread.answerTool(answer)) await thread.conversation.answer(answer);
    return {};
  });

  k.methods.define("card.answer", async (raw, call) => {
    const params = new Params("card.answer", raw);
    const thread = k.threads.require(params.string("threadId"));
    if (call.principal.kind === "agent" && call.principal.threadId !== thread.id) {
      throw new RpcFailure("unauthorized", "an agent can answer only its own thread's cards");
    }
    const toolCallId = params.string("toolCallId");
    const answer = params.optionalObject("answer");
    const kind = answer?.string("kind");
    if (answer === undefined || (kind !== "submit" && kind !== "cancel")) {
      throw params.invalid('`answer` must be `{ kind: "submit", value }` or `{ kind: "cancel" }`');
    }
    if (thread.hostState !== "running") throw gone(thread);
    const toHost: CardAnswerToHost = {
      toolCallId,
      answer: kind === "submit" ? { kind, value: answer.raw("value") ?? null } : { kind },
    };
    await thread.agent.cardAnswer(toHost);
    return {};
  });
}

function gone(thread: ThreadRuntime): RpcFailure {
  return new RpcFailure("not_found", `the agent of thread ${thread.id} is no longer running, so nothing waits there`);
}
