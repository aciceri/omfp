/**
 * Replies the native harness asks OMFP to make (DMN-1794). A confirmation reserves a single question before
 * checking the account. Only a live reservation may reach the harness. A refusal needs no account check.
 */
import type { ThreadEvent } from "@omfp/core";
import type { InteractionAnswer } from "../agent/conversation.ts";
import { RpcFailure } from "../rpc.ts";
import type { admission } from "./account.ts";

export type Decision = "allow" | "deny" | "cancel";
type Decide = (decision: Decision) => void;
type Resolution = InteractionAnswer["resolution"];
interface Question {
  readonly id: string;
  readonly decide: Decide;
  readonly check: AbortController;
  state: "waiting" | "checking" | "automatic";
}

function gone() {
  return new RpcFailure(
    "already_resolved",
    "That approval is no longer waiting. Check this thread for a newer question.",
  );
}

export class Approvals {
  readonly #open = new Map<string, Question>();
  constructor(
    private readonly check: ReturnType<typeof admission>,
    private readonly publish: (event: ThreadEvent) => void,
  ) {}

  #reserve(decide: Decide, state: "waiting" | "automatic") {
    if (this.#open.size >= 16) {
      decide("deny");
      return;
    }
    const question: Question = { id: crypto.randomUUID(), decide, check: new AbortController(), state };
    this.#open.set(question.id, question);
    return question;
  }

  ask(title: string, message: string, decide: Decide) {
    const question = this.#reserve(decide, "waiting");
    if (!question) return;
    const { id } = question;
    this.publish({ kind: "interaction", request: { method: "confirm", id, title, message } });
    return () => this.#cancel(question);
  }

  async automatic(decide: Decide) {
    const question = this.#reserve(decide, "automatic");
    if (question) await this.#approve(question);
  }

  readonly answer = async ({ interactionId, response, resolution }: InteractionAnswer) => {
    const question = this.#open.get(interactionId);
    if (question?.state !== "waiting") throw gone();
    question.state = "checking";
    if ("confirmed" in response && response.confirmed) await this.#approve(question, resolution);
    else this.#finish(question, "deny", resolution);
  };

  async #approve(question: Question, resolution?: Resolution) {
    try {
      await this.check(() => this.#finish(question, "allow", resolution), question.check.signal);
    } catch (error) {
      if (question.check.signal.aborted) {
        if (resolution) throw gone();
        return;
      }
      // A failure while delivering a decision cannot be retried, even as a denial.
      if (!this.#open.has(question.id)) throw error;
      let refusal: "limit_reached" | "thread_failed" | "unavailable" | undefined;
      try {
        this.#finish(question, "deny");
      } catch (delivery) {
        refusal =
          delivery instanceof RpcFailure && (delivery.code === "limit_reached" || delivery.code === "thread_failed")
            ? delivery.code
            : "unavailable";
      }
      if (!resolution && !refusal) return;
      const code =
        error instanceof RpcFailure && (error.code === "unauthorized" || error.code === "conflict")
          ? error.code
          : "thread_failed";
      const reason = code === "unauthorized" ? "sign-in" : code === "conflict" ? "profile" : "unavailable";
      throw new RpcFailure(
        code,
        "The original profile or sign-in could not be verified. The tool approval was withheld." +
          (refusal ? " The harness may still be waiting for the refusal." : "") +
          " Check the original session and account before asking again.",
        Object.freeze({ stage: "approval", reason, ...(refusal && { refusal }) }),
      );
    }
  }

  #finish(question: Question, decision: "allow" | "deny", resolution?: Resolution) {
    const { id } = question;
    if (!this.#open.delete(id)) throw gone();
    try {
      question.decide(decision);
    } catch (error) {
      if (question.state !== "automatic") this.publish({ kind: "interaction_cancelled", id });
      throw error;
    }
    if (question.state !== "automatic")
      this.publish(
        resolution ? { kind: "interaction_resolved", id, resolution } : { kind: "interaction_cancelled", id },
      );
  }

  #cancel(question: Question) {
    if (!this.#open.delete(question.id)) return;
    question.check.abort();
    question.decide("cancel");
    if (question.state !== "automatic") this.publish({ kind: "interaction_cancelled", id: question.id });
  }

  clear() {
    for (const question of this.#open.values()) this.#cancel(question);
  }
}
