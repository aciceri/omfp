/**
 * One native conversation per supervised worker (DMN-1723, DMN-1729). Only the harness knows its receipt
 * and terminal condition. No waiting draft is replayed after an uncertain dispatch.
 */
import { type AgentEvent, type ThreadEvent, wireEvent } from "@omfp/core";
import { type AvailableModel, EFFECT_UNKNOWN } from "@omfp/protocol";
import type { Conversation, InteractionAnswer, Said, Taken, Withdrawn } from "../agent/conversation.ts";
import type { ModelChoiceState, Queue, QueueEdit } from "../agent/operations.ts";
import type { Does } from "../capability.ts";
import { RpcFailure } from "../rpc.ts";
import { nativeRefusal, UnresolvedTurn } from "./resources.ts";

type Waiting = Withdrawn["soon"][number];
type Output = Exclude<AgentEvent, { type: "agent_start" | "agent_settled" | "queue_update" }>;
export interface Turn {
  readonly signal: AbortSignal;
  /** True once this turn has taken the prompt, including through a tool or a permission request. */
  readonly accepted: boolean;
  /** Publish the user's message only after the harness has accepted the turn. */
  accept(): void;
  emit(event: Output): void;
}
/** What a chat can run with (DMN-2032, DMN-2051). A part is present only when the installed CLI supports it. */
export interface NativeChoices {
  readonly list: () => readonly AvailableModel[];
  readonly current: () => ModelChoiceState;
  /** Switches the model. The levels come from the account's catalog for a CLI that only describes the selected one. */
  readonly setModel?: (choice: ModelPick) => Promise<ModelChoiceState> | ModelChoiceState;
  readonly thinking?: {
    readonly levels: () => readonly string[];
    readonly set: (level: string) => Promise<ModelChoiceState> | ModelChoiceState;
  };
}
export interface ModelPick {
  readonly modelId: string;
  readonly thinkingLevel?: string | undefined;
  readonly thinkingLevels?: readonly string[] | undefined;
}
export function unknownLevel(level: string, levels: readonly string[]) {
  return new RpcFailure(
    "bad_request",
    levels.length === 0
      ? `This model has no reasoning levels. ${level} was not set.`
      : `Unknown reasoning level ${level}. Choose one of: ${levels.join(", ")}.`,
  );
}
export interface Session {
  /** Resolves on terminal evidence, including after cancellation. A lost receipt or terminal signal rejects. */
  run(input: Readonly<Waiting>, turn: Turn): Promise<void>;
  steer?(input: Readonly<Waiting>, signal: AbortSignal): Promise<void>;
  answer?(answer: InteractionAnswer): Promise<void>;
  readonly choices?: NativeChoices;
}

const MAX_WAITING = 64;
function draft(input: Said): Waiting {
  const images = input.images?.map((image) => Object.freeze({ ...image }));
  if (images) Object.freeze(images);
  return Object.freeze({ text: input.text, ...(images === undefined ? {} : { images }) });
}
function user(input: Waiting, steering = false): Output {
  return {
    type: "message_end",
    message: {
      role: "user",
      ...(steering && { steering: true }),
      timestamp: Date.now(),
      content: input.images?.length ? [{ type: "text", text: input.text }, ...input.images] : input.text,
    },
  };
}
const empty = (): Withdrawn => ({ soon: [], after: [] });
function failed(errorMessage: string): Output {
  return {
    type: "message_end",
    message: { role: "assistant", stopReason: "error", errorMessage, content: [], timestamp: Date.now() },
  };
}

type DuringTurn = (signal: AbortSignal, send: () => Promise<void>) => Promise<void>;
type Receipt = ReturnType<typeof Promise.withResolvers<void>>;

type Flight = {
  readonly controller: AbortController;
  readonly done: Receipt;
  accepted: boolean;
};

export class NativeConversation implements Does<typeof Conversation> {
  #active: Flight | undefined;
  #waiting = empty();
  #stopping: Promise<Withdrawn> | undefined;
  #lost: RpcFailure | undefined;

  constructor(
    private readonly session: Session,
    private readonly publish: (event: ThreadEvent) => void,
    private readonly during: DuringTurn = (_, send) => send(),
  ) {}

  readonly say = async (input: Said): Promise<Taken> => {
    if (this.#lost) throw new UnresolvedTurn({ waiting: this.#count() });
    if (this.#stopping)
      throw new RpcFailure("conflict", "This thread is stopping. Nothing was sent. Wait for it to stop.");
    const active = this.#active;
    const message = draft(input);
    const taken = Object.freeze({ promptId: crypto.randomUUID() });
    if (input.when === "into-turn" || (input.when === "soon" && active?.accepted && this.session.steer)) {
      if (!active?.accepted)
        throw new RpcFailure("conflict", "No active turn took this message. Send it as a new prompt.");
      if (!this.session.steer)
        throw new RpcFailure("unsupported", "This agent cannot take input mid-turn. Queue the message instead.");
      await this.session.steer(message, active.controller.signal);
      if (this.#active !== active)
        throw new RpcFailure(
          "conflict",
          "The turn ended while steering. Check its history before sending again.",
          EFFECT_UNKNOWN,
        );
      this.publish(wireEvent(user(message, true)));
    } else if (active) {
      if (input.when === "alone")
        throw new RpcFailure("omp_error", "A turn already runs. Nothing was sent. Queue the message or wait.");
      if (this.#count() >= MAX_WAITING)
        throw new RpcFailure(
          "limit_reached",
          "This thread has 64 waiting messages. Keep the draft and try again after a turn finishes.",
        );
      this.#waiting[input.when].push(message);
      this.#queue();
    } else {
      const receipt = Promise.withResolvers<void>();
      this.#start(message, receipt);
      await receipt.promise;
    }
    return taken;
  };

  /** Edit the first matching draft in place, keeping images with their message (DMN-1772). */
  readonly queue: Does<typeof Queue, true> = {
    queueRemove: (edit) => {
      const { images } = this.#take(edit);
      this.#queue();
      return images?.length ? { removed: true, images: [...images] } : { removed: true };
    },
    queuePromote: (edit) => {
      this.#waiting.soon.push(this.#take(edit));
      this.#queue();
      return { promoted: true };
    },
  };

  #take({ message, queue }: QueueEdit) {
    if (this.#lost) throw this.#lost;
    if (this.#stopping)
      throw new RpcFailure("conflict", "The turn is stopping. The queue stays with the drafts returned by Stop.");
    const group = queue === "steering" ? this.#waiting.soon : this.#waiting.after;
    const at = group.findIndex((item) => item.text === message);
    const draft = group[at];
    if (!draft)
      throw new RpcFailure("not_found", "That message is not queued. The queue is unchanged. Check the latest drafts.");
    group.splice(at, 1);
    return draft;
  }

  readonly stop = async (_input: null): Promise<Withdrawn> => {
    if (this.#stopping) {
      await this.#stopping;
      return empty();
    }
    const active = this.#active;
    if (!active) {
      if (this.#lost) throw this.#lost;
      return empty();
    }
    const pending = this.#stop(active);
    this.#stopping = pending;
    try {
      return await pending;
    } finally {
      this.#stopping = undefined;
    }
  };

  readonly answer = async (request: InteractionAnswer) => {
    if (!this.session.answer || !this.#active?.accepted || this.#stopping)
      throw new RpcFailure(
        "already_resolved",
        "That question is no longer waiting. Check this thread for a newer request.",
      );
    await this.session.answer(request);
    return null;
  };

  async #stop(active: Flight): Promise<Withdrawn> {
    active.controller.abort();
    await active.done.promise;
    if (this.#lost) throw this.#lost;
    const waiting = this.#waiting;
    this.#waiting = empty();
    if (waiting.soon.length || waiting.after.length) this.#queue();
    return waiting;
  }

  #count() {
    return this.#waiting.soon.length + this.#waiting.after.length;
  }
  #queue() {
    const texts = (list: Waiting[]) => list.map((x) => x.text);
    this.publish(
      wireEvent({ type: "queue_update", steering: texts(this.#waiting.soon), followUp: texts(this.#waiting.after) }),
    );
  }

  #start(message: Waiting, receipt?: Receipt) {
    const flight: Flight = { controller: new AbortController(), done: Promise.withResolvers<void>(), accepted: false };
    this.#active = flight;
    const turn: Turn = {
      signal: flight.controller.signal,
      get accepted() {
        return flight.accepted;
      },
      accept: () => {
        if (this.#active !== flight || flight.accepted) return;
        flight.accepted = true;
        this.publish(wireEvent({ type: "agent_start" }));
        this.publish(wireEvent(user(message)));
        receipt?.resolve();
      },
      emit: (event) => {
        if (this.#active === flight && flight.accepted) this.publish(wireEvent(event));
      },
    };
    void this.#run(message, turn, flight, receipt);
  }

  async #run(message: Waiting, turn: Turn, flight: Flight, receipt?: Receipt) {
    try {
      // Only a completed, accepted turn can clear its pending receipt. Keep the adapter as the method receiver.
      await this.during(turn.signal, async () => {
        await this.session.run(message, turn);
        if (!flight.accepted) throw new Error("The agent ended a turn without its acceptance receipt.");
      });
    } catch (error) {
      const refused = !flight.accepted && nativeRefusal(error);
      // Another owner may have claimed this journal after startup, before this worker could send.
      const blocked = !flight.accepted && error instanceof UnresolvedTurn;
      const failure =
        refused || blocked
          ? error
          : new RpcFailure(
              "thread_failed",
              "The agent lost contact during a turn. Work may have run. Check the original session before restarting.",
              { ...EFFECT_UNKNOWN, waiting: this.#count() },
            );
      if (!refused) this.#lost = failure;
      if (!flight.accepted && receipt) receipt.reject(failure);
      else {
        // A queued message was already accepted by OMFP. Show it and its failure so the user can recover it.
        if (!flight.accepted) turn.accept();
        turn.emit(failed(failure.message));
      }
    } finally {
      this.#active = undefined;
      if (flight.accepted) this.publish(wireEvent({ type: "agent_settled", aborted: turn.signal.aborted }));
      flight.done.resolve();
      if (!turn.signal.aborted && !this.#lost) {
        const next = this.#waiting.soon.shift() ?? this.#waiting.after.shift();
        if (next) {
          this.#queue();
          this.#start(next);
        }
      }
    }
  }
}
