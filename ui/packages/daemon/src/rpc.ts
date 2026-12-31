/**
 * Messages between the kernel and its hosts (#396): each side of a `postMessage` port can call the other side's
 * handlers and get one answer per call, or send one-way notices. The kernel's calls carry a deadline (see
 * `supervisor.ts`); a host's calls to the kernel do not, since the kernel never runs agent code and answers in bounded
 * time.
 *
 * Every frame of a call or a notice carries the caller's trace context (W3C `traceparent`/`tracestate`, DMN-1263) when
 * telemetry is on: a call is a client span on the calling side and a server span on the answering side, its child, and
 * a notice's handler runs in the sender's context, so one prompt is one trace across the kernel and its hosts. The
 * heartbeat (`ping`) and `telemetry.flush` are never traced.
 */

import { isObject } from "@omfp/core";
import { EFFECT_UNKNOWN } from "@omfp/protocol";
import { type Context, context, propagation, ROOT_CONTEXT, SpanKind, trace } from "@opentelemetry/api";
import { endSpan, failureOf, tracer } from "./telemetry/signals.ts";

/**
 * A failure carried across the port: the protocol's error code, a message, and the error's `details` when it has some
 * (e.g. the `threadId` of a thread `threads.create` kept after a refused first prompt), so a caller on the other side
 * can recover rather than repeat the operation.
 */
export interface RpcError {
  code: string;
  message: string;
  details?: unknown;
}

/** One frame on the port. */
export type RpcFrame =
  | { rpc: "call"; id: number; method: string; params: unknown; trace?: TraceCarrier }
  | { rpc: "result"; id: number; ok: true; value: unknown }
  | { rpc: "result"; id: number; ok: false; error: RpcError }
  | { rpc: "notice"; name: string; payload: unknown; trace?: TraceCarrier };

/** The W3C trace context of a frame: `traceparent` and, when there is one, `tracestate`. */
export type TraceCarrier = Record<string, string>;

/** Calls that are no span and carry no trace context: the heartbeat and the last export. */
const UNTRACED: ReadonlySet<string> = new Set(["ping", "telemetry.flush"]);

/** The part of a `Worker` or of a worker's global scope the endpoint uses. */
export interface Port {
  /** A synchronous throw means the frame was refused before delivery. */
  postMessage(message: unknown): void;
}

/** Thrown by a handler to answer with a protocol error code (and its details) instead of `internal`. */
export class RpcFailure extends Error {
  readonly details: unknown;

  constructor(
    readonly code: string,
    message: string,
    details?: unknown,
  ) {
    super(message);
    this.name = "RpcFailure";
    this.details = details;
  }
}

/** Answers calls of the other side: the method's result, or a thrown error. */
export type Handler = (params: unknown) => unknown;

/** Receives notices of the other side. */
export type NoticeHandler = (payload: unknown) => void;

interface Pending {
  resolve(value: unknown): void;
  reject(error: RpcFailure): void;
  timer: ReturnType<typeof setTimeout> | undefined;
}

/** Thrown by `call` when the other side did not answer before the deadline. */
export const DEADLINE = "deadline";

/** Thrown by `call` (and to every pending call) once the endpoint was closed. */
export const CLOSED = "closed";

/** One side of the port. */
export class Endpoint {
  private next = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly handlers = new Map<string, Handler>();
  private readonly notices = new Map<string, NoticeHandler>();
  private closed: RpcError | undefined;
  private refused: RpcError | undefined;

  constructor(private readonly port: Port) {}

  /** A delayed operation cannot inherit the port of a replacement worker. */
  get connected(): boolean {
    return this.closed === undefined;
  }

  /** A draining host can still send its final notice, but the kernel no longer answers its calls. */
  get canCall(): boolean {
    return this.refused === undefined && this.closed === undefined;
  }

  /** Whether this endpoint installed a handler before announcing readiness. */
  handles(method: string): boolean {
    return this.handlers.has(method);
  }

  /** Answers the other side's calls of `method`. */
  handle(method: string, handler: Handler): void {
    this.handlers.set(method, handler);
  }

  /** Receives the other side's notices named `name`. */
  onNotice(name: string, handler: NoticeHandler): void {
    this.notices.set(name, handler);
  }

  /** Calls the other side's `method`; rejects with `DEADLINE` after `deadlineMs` when given. */
  call(method: string, params: unknown, deadlineMs?: number): Promise<unknown> {
    const refused = this.closed ?? this.refused;
    if (refused) return Promise.reject(new RpcFailure(refused.code, refused.message));
    if (UNTRACED.has(method)) return this.send(method, params, deadlineMs, undefined);
    const span = tracer().startSpan(method, { kind: SpanKind.CLIENT, attributes: rpcAttributes(method) });
    const sent = this.send(method, params, deadlineMs, carrier(trace.setSpan(context.active(), span)));
    sent.then(
      () => endSpan(span),
      (error: unknown) => endSpan(span, failureOf(error)),
    );
    return sent;
  }

  private send(method: string, params: unknown, deadlineMs: number | undefined, carried: TraceCarrier | undefined) {
    const id = this.next++;
    const { promise, resolve, reject } = Promise.withResolvers<unknown>();
    const timer =
      deadlineMs === undefined
        ? undefined
        : setTimeout(() => {
            this.pending.delete(id);
            reject(new RpcFailure(DEADLINE, `${method} did not answer within ${deadlineMs} ms`, EFFECT_UNKNOWN));
          }, deadlineMs);
    this.pending.set(id, { resolve, reject, timer });
    const frame: RpcFrame = { rpc: "call", id, method, params };
    try {
      this.port.postMessage(carried === undefined ? frame : { ...frame, trace: carried });
    } catch (error) {
      this.pending.delete(id);
      clearTimeout(timer);
      reject(
        new RpcFailure("internal", `${method} was not sent. ${refusal(error)} Check the request before retrying.`),
      );
    }
    return promise;
  }

  /** Sends a one-way notice. */
  notify(name: string, payload: unknown): void {
    if (this.closed) return;
    const carried = carrier(context.active());
    const frame: RpcFrame = { rpc: "notice", name, payload };
    this.port.postMessage(carried === undefined ? frame : { ...frame, trace: carried });
  }

  /**
   * Feeds one message of the port; returns `false` when it is no frame of this protocol. A frame lacking what its kind
   * carries, or a notice its handler cannot take, throws before any call is settled (DMN-1715): whoever feeds the
   * port decides what that costs the sender.
   */
  receive(message: unknown): boolean {
    const frame = parseFrame(message);
    if (frame === undefined) return false;
    switch (frame.rpc) {
      case "call":
        if (!this.closed) void this.answer(frame.id, frame.method, frame.params, frame.trace);
        return true;
      case "result": {
        const pending = this.pending.get(frame.id);
        if (!pending) return true;
        this.pending.delete(frame.id);
        clearTimeout(pending.timer);
        if (frame.ok) pending.resolve(frame.value);
        else pending.reject(new RpcFailure(frame.error.code, frame.error.message, frame.error.details));
        return true;
      }
      case "notice": {
        const handler = this.notices.get(frame.name);
        if (handler !== undefined) context.with(extracted(frame.trace), () => handler(frame.payload));
        return true;
      }
    }
  }

  /** Fails every pending call with `error` and refuses later ones. */
  close(error: RpcError = { code: CLOSED, message: "the other side is gone" }): void {
    this.closed = error;
    this.refuseCalls(error);
  }

  /**
   * Fails every pending call and every later one with `error`; notices and answers still go out. A pending call was
   * sent: what it asked for may have been done (PRT-635). A later one is never sent.
   */
  refuseCalls(error: RpcError): void {
    this.refused = error;
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(new RpcFailure(error.code, error.message, EFFECT_UNKNOWN));
      this.pending.delete(id);
    }
  }

  private async answer(id: number, method: string, params: unknown, carried: TraceCarrier | undefined): Promise<void> {
    const handler = this.handlers.get(method);
    let frame: RpcFrame;
    if (!handler) {
      frame = { rpc: "result", id, ok: false, error: { code: "not_found", message: `no method ${method}` } };
    } else if (UNTRACED.has(method)) {
      frame = await context.with(ROOT_CONTEXT, () => settle(id, handler, params));
    } else {
      const parent = extracted(carried);
      const span = tracer().startSpan(method, { kind: SpanKind.SERVER, attributes: rpcAttributes(method) }, parent);
      frame = await context.with(trace.setSpan(parent, span), () => settle(id, handler, params));
      endSpan(span, frame.ok ? undefined : frame.error);
    }
    if (this.closed) return;
    try {
      this.port.postMessage(frame);
    } catch (error) {
      // The handler ran. Losing the answer does not mean its work can be repeated.
      const message = `The reply to ${method} was lost. ${refusal(error)} Check the outcome before retrying.`;
      const failure = { code: "internal", message, details: EFFECT_UNKNOWN };
      try {
        this.port.postMessage({ rpc: "result", id, ok: false, error: failure } satisfies RpcFrame);
      } catch (fallback) {
        // Even a plain error could not cross. Fail pending calls and let the heartbeat replace this host.
        this.close({ code: CLOSED, message: `${message} The error reply also failed. ${refusal(fallback)}` });
      }
    }
  }
}

/** A native clone error may quote the contents of the message. Keep only the reason. */
function refusal(error: unknown): string {
  return error instanceof DOMException && error.name === "DataCloneError"
    ? "The worker port could not copy the message."
    : "The worker port refused the message.";
}

/** The result frame of `handler`'s answer to call `id`. */
async function settle(id: number, handler: Handler, params: unknown): Promise<Extract<RpcFrame, { rpc: "result" }>> {
  try {
    return { rpc: "result", id, ok: true, value: await handler(params) };
  } catch (error) {
    return { rpc: "result", id, ok: false, error: toRpcError(error) };
  }
}

/** The span attributes of a call of `method` across the port. */
function rpcAttributes(method: string) {
  return { "rpc.system": "omfp.host", "rpc.method": method };
}

/** The trace context of `ctx` as a frame carries it; `undefined` without one (telemetry off, no active span). */
function carrier(ctx: Context): TraceCarrier | undefined {
  const out: TraceCarrier = {};
  propagation.inject(ctx, out);
  return Object.keys(out).length === 0 ? undefined : out;
}

/** The context a frame's trace context names; the root context without one. */
function extracted(carrier: TraceCarrier | undefined): Context {
  return carrier === undefined ? ROOT_CONTEXT : propagation.extract(ROOT_CONTEXT, carrier);
}

/** The error a thrown value becomes on the port. */
export function toRpcError(error: unknown): RpcError {
  if (error instanceof RpcFailure) {
    return error.details === undefined
      ? { code: error.code, message: error.message }
      : { code: error.code, message: error.message, details: error.details };
  }
  if (error instanceof Error) return { code: "internal", message: error.message };
  return { code: "internal", message: String(error) };
}

/** The frame `message` is, its fields taken one by one; `undefined` when it is no frame of this protocol. */
function parseFrame(message: unknown): RpcFrame | undefined {
  if (!isObject(message) || !("rpc" in message)) return undefined;
  const { rpc, id, method, params, ok, value, error, name, payload } = message;
  const trace = isObject(message.trace) ? { trace: strings(message.trace) } : {};
  if (rpc === "call" && typeof id === "number" && typeof method === "string")
    return { rpc, id, method, params, ...trace };
  if (rpc === "notice" && typeof name === "string") return { rpc, name, payload, ...trace };
  if (rpc === "result" && typeof id === "number" && ok === true) return { rpc, id, ok, value };
  if (rpc === "result" && typeof id === "number" && ok === false && isObject(error)) {
    const { code, message: text, details } = error;
    if (typeof code === "string" && typeof text === "string") {
      return { rpc, id, ok, error: details === undefined ? { code, message: text } : { code, message: text, details } };
    }
  }
  throw new RpcFailure(
    "bad_request",
    `malformed "${String(rpc)}" frame of a host port: a call carries a numeric id and a method, a result a numeric id ` +
      `and, failed, its error's code and message, a notice a name; this one carries ${Object.keys(message).join(", ")}`,
  );
}

/** The entries of `record` that are strings. */
function strings(record: Record<string, unknown>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(record).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
  );
}
