/**
 * Capabilities (DMN-1722): what one side of a host's port may ask of the other, said once. A capability is a record
 * of requests; each has its name on the port, the type of what is asked and the decoder of what is answered. From
 * that record come the interface of whatever implements it (`Does`), the handlers of the side that answers (`serve`)
 * and the functions of the side that asks (`asking`), so neither side names a method as a text or casts an answer.
 *
 * A capability says what is asked and by what rules, in omfp's terms, in each request's comment. How it is done is in
 * what implements it, and a capability names none of that. What is asked is typed and not parsed: the kernel made it.
 * What is answered is parsed: the answering side runs code the kernel does not own.
 */

import { decode } from "@omfp/core";
import { type Endpoint, RpcFailure } from "./rpc.ts";

/** One request: `Ask` is what is asked, `answer` decodes what is answered. */
export interface Request<Ask, Answer> {
  readonly name: string;
  readonly answer: decode.Decoder<Answer>;
  /** How long the asker waits for the answer, when not as long as for any call of the port. */
  readonly deadlineMs?: number;
  /** Never there: carries the type of what is asked. */
  readonly asks?: (asked: Ask) => void;
}

export function request<Ask, Answer>(
  name: string,
  answer: decode.Decoder<Answer>,
  deadlineMs?: number,
): Request<Ask, Answer> {
  return deadlineMs === undefined ? { name, answer } : { name, answer, deadlineMs };
}

/** The answer of a request that answers nothing. */
export const nothing: decode.Decoder<null> = (value) => (value === null || value === undefined ? null : decode.fail());

/** Requests by the names their two sides call them in code. */
export type Capability = Readonly<Record<string, Request<never, unknown>>>;

/** What implements `C`, and what asks it from afar: one function for each request. */
export type Does<C extends Capability> = {
  readonly [K in keyof C]: C[K] extends Request<infer Ask, infer Answer> ? (asked: Ask) => Promise<Answer> : never;
};

/** Answers the requests of `capability` that arrive on `endpoint` with `does`. */
export function serve<C extends Capability>(endpoint: Pick<Endpoint, "handle">, capability: C, does: Does<C>): void {
  // `Does<C>` gives every request of `C` its function; what is asked was typed by the same record where it was sent.
  const functions: Readonly<Record<string, (asked: unknown) => Promise<unknown>>> = does;
  for (const [key, { name }] of Object.entries(capability)) {
    const answer = functions[key];
    if (answer !== undefined) endpoint.handle(name, answer);
  }
}

/** `capability` as functions asking through `call`: each sends its request by name and parses what is answered. */
export function asking<C extends Capability>(
  capability: C,
  call: (name: string, asked: unknown, deadlineMs?: number) => Promise<unknown>,
): Does<C> {
  const ask =
    ({ name, answer, deadlineMs }: Request<never, unknown>) =>
    async (asked: unknown): Promise<unknown> => {
      const answered = await call(name, asked, deadlineMs);
      try {
        return answer(answered);
      } catch (error) {
        if (!(error instanceof decode.Invalid)) throw error;
        throw new RpcFailure(
          "internal",
          `${name} was answered with a value that is not what this request is answered with`,
        );
      }
    };
  // One function for each request of `C`, each answering what its request's decoder made.
  return Object.fromEntries(Object.entries(capability).map(([key, each]) => [key, ask(each)])) as Does<C>;
}
