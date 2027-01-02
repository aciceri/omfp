/**
 * The kernel's method and topic registries (`KernelContext.methods`, `KernelContext.topics`): features define the
 * protocol's methods and topics here; connections, thread hosts and workspace hosts reach them through the same
 * registries. A method nobody defined is `bad_request` (`unknown method`, or `not supported` for a method of the
 * protocol's table this daemon has not), as the Rust daemon answers; a topic name is `<prefix>` or `<prefix>/<id>`.
 *
 * Every method call is a server span named after the method (DMN-1262): `rpc.method`, the caller's `omfp.client`
 * (the window's client name, `thread/<id>`, `workspace/<id>`, `user`) and `omfp.client.kind` (`window`, `agent`,
 * `workspace`, `user`), and on failure its error code as `error.type`, also counted in `omfp.errors`.
 */

import { METHODS, type MethodName, parseTopic } from "@omfp/protocol";
import { context, SpanKind, trace } from "@opentelemetry/api";
import { RpcFailure } from "../rpc.ts";
import { countError, endSpan, failureOf, tracer } from "../telemetry/signals.ts";
import type {
  CallContext,
  CalledListener,
  MethodHandler,
  MethodRegistry,
  TopicProvider,
  TopicRegistry,
} from "./context.ts";
import { EventLog, type TopicSource } from "./event-log.ts";
import { secret } from "./ids.ts";

/** Events a topic log keeps for replay by default. */
const DEFAULT_CAPACITY = 4096;
/** Ids of topics: as `@omfp/protocol`'s `parseTopic` takes them. */
const TOPIC_ID = /^[A-Za-z0-9_-]+$/;

/** The protocol's methods. */
export class Methods implements MethodRegistry {
  readonly #handlers = new Map<string, MethodHandler>();
  readonly #called = new Set<CalledListener>();
  /** The defects logged already: a method that calls another fails on the same error again. */
  readonly #logged = new WeakSet<Error>();

  /** `log` hears of a method that failed on a defect, the one place every caller's call passes (DMN-1723). */
  constructor(private readonly log: (line: string) => void) {}

  define(name: string, handler: MethodHandler): void {
    if (this.#handlers.has(name)) throw new Error(`method ${name} is already defined`);
    this.#handlers.set(name, handler);
  }

  has(name: string): boolean {
    return this.#handlers.has(name);
  }

  names(): string[] {
    return [...this.#handlers.keys()].sort();
  }

  call(name: string, params: unknown, call: CallContext): Promise<unknown> {
    const span = tracer().startSpan(name, {
      kind: SpanKind.SERVER,
      attributes: {
        "rpc.system": "omfp",
        "rpc.method": name,
        "omfp.client": call.client,
        "omfp.client.kind": call.principal.kind,
      },
    });
    return context.with(trace.setSpan(context.active(), span), async () => {
      try {
        const handler = this.#handlers.get(name);
        if (handler === undefined) {
          throw new RpcFailure(
            "bad_request",
            METHODS.includes(name as MethodName)
              ? `\`${name}\` is not supported by this daemon`
              : `unknown method \`${name}\``,
          );
        }
        const result = await handler(params, call);
        endSpan(span);
        for (const listener of [...this.#called]) listener(name, params, call, undefined);
        return result;
      } catch (error) {
        const failure = failureOf(error);
        endSpan(span, failure);
        countError("rpc", failure.code);
        // A refusal is an answer; anything else thrown is a defect, and this is where its trace still exists. The
        // message goes first, by itself: not every runtime's trace repeats it.
        if (!(error instanceof RpcFailure || (error instanceof Error && this.#logged.has(error)))) {
          if (error instanceof Error) this.#logged.add(error);
          const trace = error instanceof Error && error.stack !== undefined ? `\n${error.stack}` : "";
          this.log(`${name} failed on a defect: ${String(error)}${trace}`.slice(0, 4_000));
        }
        for (const listener of [...this.#called]) listener(name, params, call, error);
        throw error;
      }
    });
  }

  onCalled(listener: CalledListener): () => void {
    this.#called.add(listener);
    return () => {
      this.#called.delete(listener);
    };
  }
}

/** The protocol's topics. */
export class Topics implements TopicRegistry {
  readonly #providers = new Map<string, TopicProvider>();

  /** `send(name, frame)` delivers a serialized `transient` frame to the windows following topic `name`. */
  constructor(private readonly send: (name: string, frame: string) => void) {}

  define(prefix: string, provider: TopicProvider): void {
    if (prefix.includes("/") || prefix === "") throw new Error(`invalid topic prefix ${prefix}`);
    if (this.#providers.has(prefix)) throw new Error(`topic ${prefix} is already defined`);
    this.#providers.set(prefix, provider);
  }

  async open(name: string): Promise<TopicSource> {
    const slash = name.indexOf("/");
    const prefix = slash < 0 ? name : name.slice(0, slash);
    const id = slash < 0 ? undefined : name.slice(slash + 1);
    const provider = this.#providers.get(prefix);
    if (provider === undefined || (id !== undefined && !TOPIC_ID.test(id))) {
      const known = parseTopic(name);
      throw new RpcFailure(
        "bad_request",
        known === undefined || provider !== undefined
          ? `unknown topic \`${name}\``
          : `this daemon has no \`${known.kind}\` topics`,
      );
    }
    return await provider(id);
  }

  log<E, S>(name: string, state: S, apply: (state: S, event: E) => S, capacity = DEFAULT_CAPACITY): EventLog<E, S> {
    return new EventLog(name, secret(12), state, apply, capacity);
  }

  transient(name: string, event: unknown): void {
    this.send(name, JSON.stringify({ type: "transient", topic: name, event }));
  }
}
