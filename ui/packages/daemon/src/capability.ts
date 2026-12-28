/**
 * One declaration per host operation (DMN-1722, DMN-1724). Each side decodes the data it receives. The kernel
 * and its workers share a build and a private port. No request survives replacement of either endpoint.
 */

import { agentMessage, decode, workerEvent } from "@omfp/core";
import { EFFECT_UNKNOWN } from "@omfp/protocol";
import { type Endpoint, RpcFailure } from "./rpc.ts";

/** One request: `Ask` is what is asked, `answer` decodes what is answered. */
export interface Request<Ask, Answer> {
  readonly name: string;
  readonly answer: decode.Decoder<Answer>;
  /** How long the asker waits for the answer, when not as long as for any call of the port. */
  readonly deadlineMs: number | undefined;
  readonly input: decode.Decoder<Ask>;
}

export function request<Ask, Answer>(
  name: string,
  input: decode.Decoder<Ask>,
  answer: decode.Decoder<Answer>,
  deadlineMs?: number,
): Request<Ask, Answer> {
  return Object.freeze({ name, input, answer, deadlineMs });
}

/** The answer of a request that answers nothing. */
export const nothing: decode.Decoder<null> = (value) => (value === null || value === undefined ? null : decode.fail());

/** Requests by the names their two sides call them in code. */
export type Capability = Readonly<Record<string, Request<unknown, unknown>>>;

/** What implements `C`, and what asks it from afar: one function for each request. */
export type Does<C extends Capability, Local extends boolean = false> = {
  readonly [K in keyof C]: C[K] extends Request<infer Ask, infer Answer>
    ? (asked: Ask) => Promise<Answer> | (Local extends true ? Answer : never)
    : never;
};

/** Answers the requests of `capability` that arrive on `endpoint` with `does`. */
export function serve<C extends Capability>(
  endpoint: Pick<Endpoint, "handle">,
  capability: C,
  does: Does<C, true>,
): void {
  for (const key of Object.keys(capability)) {
    const operation = capability[key];
    const answer = does[key];
    if (!operation || !answer) throw new Error(`Missing host handler for ${key}. The host cannot serve this contract.`);
    endpoint.handle(operation.name, (raw) => answer(readRequest(operation, raw)));
  }
}

/** A registry that also supplies the caller can share the endpoint's request reader. */
export function readRequest<Ask>(operation: Request<Ask, unknown>, raw: unknown): Ask {
  return receive(operation.input, raw, operation.name, "request");
}

export function readReply<Answer>(operation: Request<unknown, Answer>, raw: unknown): Answer {
  return receive(operation.answer, raw, operation.name, "reply");
}

/** Structured clones arrive owned by this endpoint. Only bounded data may escape into a handler or caller. */
function receive<T>(read: decode.Decoder<T>, raw: unknown, name: string, side: "request" | "reply" | "notice"): T {
  try {
    checkData(raw, false);
    const value = read(raw);
    checkData(value, true);
    return value;
  } catch (error) {
    if (!(error instanceof decode.Invalid)) throw error;
    if (side === "notice")
      throw new RpcFailure(
        "internal",
        "A thread worker sent an invalid event. The worker must stop. Check the thread before resuming.",
      );
    if (side === "request")
      throw new RpcFailure(
        "bad_request",
        `${name} needs a valid request. No work started. Check the arguments and try again.`,
      );
    throw new RpcFailure(
      "internal",
      `${name} returned an invalid reply. The action may have run. Check the thread before retrying.`,
      EFFECT_UNKNOWN,
    );
  }
}

/** One-way private notices also cross a lifetime boundary. A bad notice retires only its worker. */
export function readNotice(raw: unknown) {
  return receive(workerEvent, raw, "thread.event", "notice");
}

/** A journal row is one owned JSON message. Bound and freeze its open fields independently (DMN-2116). */
export function readSavedMessage(text: string) {
  const message = agentMessage(JSON.parse(text));
  checkData(message, true);
  return message;
}

/** Limit even opaque data on the port. A cloned graph may contain cycles, sparse arrays or non-JSON objects. */
function checkData(root: unknown, freeze: boolean): void {
  // A session tree can be thousands of entries deep. Bound the total work and pending storage, not its height.
  const leaving = Symbol();
  const ancestors = new Set<unknown>();
  const pending: unknown[] = [root];
  let left = 1_000_000;
  while (pending.length) {
    const value = pending.pop();
    if (value === leaving) {
      ancestors.delete(pending.pop());
      continue;
    }
    if (!freeze && value === undefined) continue;
    if (value === null || typeof value === "boolean" || typeof value === "string" || Number.isFinite(value)) continue;
    if (typeof value !== "object" || ancestors.has(value)) decode.fail();
    ancestors.add(value);
    pending.push(value, leaving);
    if (Array.isArray(value)) {
      left -= value.length;
      if (left < 0) decode.fail();
      for (const item of value) pending.push(item);
    } else {
      if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) decode.fail();
      for (const key of Object.keys(value)) {
        if (--left < 0) decode.fail();
        // Structured clones retain absent optional SDK fields (for example a tree node's label).
        const field: unknown = Reflect.get(value, key);
        if (field !== undefined) pending.push(field);
      }
    }
    if (freeze) Object.freeze(value);
  }
}

/** `capability` as functions asking through `call`: each sends its request by name and parses what is answered. */
export function asking<C extends Capability>(
  capability: C,
  call: (name: string, asked: unknown, deadlineMs?: number) => Promise<unknown>,
): Does<C> {
  const ask =
    (operation: Request<unknown, unknown>) =>
    async (asked: unknown): Promise<unknown> =>
      readReply(operation, await call(operation.name, asked, operation.deadlineMs));
  // One function for each request of `C`, each answering what its request's decoder made.
  return Object.fromEntries(Object.entries(capability).map(([key, each]) => [key, ask(each)])) as Does<C>;
}
