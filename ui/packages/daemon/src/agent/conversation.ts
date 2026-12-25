/**
 * The conversation with a thread's agent (DMN-1723): what the kernel asks of it, whatever runs it. Every kind of agent
 * answers these three requests; what an agent can do beyond them is a capability of its own.
 *
 * The rules every implementation keeps:
 * - Once `say` is answered the message is the agent's, and shows in the thread's events as a user message when the
 *   agent takes it up. A refused `say` shows nothing and changes nothing.
 * - A turn that started settles once in the thread's events, however it ends.
 * - Once `stop` is answered no turn runs and nothing waits for one: what waited is in the answer, as it was said.
 *
 * Nothing here says how an agent does any of it: its queue, its session and its model are its own. The requests keep
 * the names they had on the port before they were a capability, which are the names of their spans (DMN-1263).
 */

import { decode, isObject, resolution } from "@omfp/core";
import type { InteractionResponse } from "@omfp/protocol";
import { nothing, request } from "../capability.ts";

const { arrayOf, oneOf, optional, str, struct } = decode;

/**
 * How long the kernel waits for an answer that depends on a model, on the agent's settling or on a command of the
 * user (taking a message may first sign in again; a stop ends a tool): ten minutes, where a host's usual deadline is
 * seconds. A dead host is caught by its heartbeat, not by this deadline.
 */
export const LONG_CALL_DEADLINE_MS = 10 * 60_000;

/** An image of a message. */
export const Image = struct({ type: oneOf(["image"]), data: str, mimeType: str });
export type Image = decode.Of<typeof Image>;

/** Alone starts a turn. Soon and after can wait. Into-turn refuses idle agents. */
const When = oneOf(["alone", "soon", "after", "into-turn"]);
export type When = decode.Of<typeof When>;
const Said = struct({ text: str, images: optional(arrayOf(Image)), when: When });
export type Said = Readonly<Omit<decode.Of<typeof Said>, "images"> & { images?: readonly Image[] }>;

/** The protocol has five alternatives. An ambiguous answer must never confirm a command (DMN-1719). */
export function response(raw: unknown): InteractionResponse {
  if (!isObject(raw)) return decode.fail();
  const keys = ["value", "confirmed", "cancelled", "answers", "data"].filter((key) => Object.hasOwn(raw, key));
  if (keys.length !== 1) return decode.fail();
  switch (keys[0]) {
    case "confirmed":
      return { confirmed: raw.confirmed === true };
    case "cancelled":
      return raw.cancelled === true ? { cancelled: true } : decode.fail();
    case "value":
      return { value: str(raw.value) };
    case "answers":
      return { answers: arrayOf(decode.json)(raw.answers) };
    case "data":
      return { data: decode.object(raw.data) };
    default:
      return decode.fail();
  }
}

const InteractionAnswer = struct({ interactionId: str, response, resolution });
export type InteractionAnswer = decode.Of<typeof InteractionAnswer>;

/** That the agent took what was said. */
export const Taken = struct({
  promptId: str,
  /** The agent answered it without a turn, as a command of its own. */
  handled: optional<true>((value) => (value === true ? true : decode.fail())),
});
export type Taken = decode.Of<typeof Taken>;

const Waiting = struct({ text: str, images: optional(arrayOf(Image)) });
/** What waited for the running turn when it was stopped, for whoever said it to have it again (UI-063, UI-1082). */
export const Withdrawn = struct({ soon: arrayOf(Waiting), after: arrayOf(Waiting) });
export type Withdrawn = decode.Of<typeof Withdrawn>;

export const Conversation = {
  /**
   * The user said something. Answered once the agent took it, not once it replied. Refused with `omp_error` when the
   * agent cannot take it now (`alone` while a turn runs, no model it can use), and with `conflict` when it is for the
   * running turn only and none runs.
   */
  say: request<Said, Taken>("thread.prompt", Said, Taken, LONG_CALL_DEADLINE_MS),
  /** Ends the turn under way, and the user's own command if one runs, and takes back what waited for the turn. */
  stop: request("session.abort", nothing, Withdrawn, LONG_CALL_DEADLINE_MS),
  /** The user answered what the agent asked (an `interaction` event); `already_resolved` when it no longer waits. */
  answer: request("thread.interaction_respond", InteractionAnswer, nothing),
};
