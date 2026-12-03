/**
 * One WebSocket connection (port of the Rust daemon's `server/connection.rs`): `system.hello` first, within
 * `HELLO_TIMEOUT_MS` (anything else closes with 4401; a wrong token answers `unauthorized` and closes with 4401; an
 * unsupported protocol answers `version_mismatch` and closes with 4426), then requests and topic subscriptions. Until
 * its token checked out the connection holds one of the daemon's unauthenticated permits (DMN-184).
 *
 * Requests run concurrently and may be answered out of order. A subscription's response is followed by its replayed
 * events, then its live ones, in `seq` order; a thread topic is first hydrated from its session file, and a later
 * `subscribe` or `unsubscribe` of the same topic supersedes one still waiting for that. A thread's subscription watches
 * the thread unless `watch: false` only keeps it (PRT-025, PRT-222); `watch { topic, watch }` changes that on the live
 * subscription, without a new snapshot (PRT-223).
 *
 * Outbound frames are bounded by `outboundLimitBytes` (PRT-023): an event or a replay is sent only when what the socket
 * buffers plus the frame fits; otherwise the client has fallen behind, the topic is dropped with `resync_required` and
 * the connection stays open. Responses are always sent, since the client waits for them (it ignores `resync_required`
 * of a topic whose `subscribe` is pending); a snapshot answering a client that is already behind is followed by
 * `resync_required` at once, and one sent to a client that buffers nothing goes out whatever its size, as it could
 * never be delivered otherwise.
 */

import { type ErrorBody, type HelloResult, PROTOCOL_VERSION, type Response, type ResyncRequired } from "@omfp/protocol";
import type { ServerWebSocket } from "bun";
import { RpcFailure } from "../rpc.ts";
import type { CdpSocketData } from "./cdp-relay.ts";
import type { CallContext, MethodRegistry, TopicRegistry } from "./context.ts";
import { Params, toErrorBody } from "./errors.ts";
import type { ThreadWatch } from "./threads.ts";
import type { WindowLink, Windows } from "./windows.ts";

/** Close code of a connection that did not authenticate (PRT-001). */
export const CLOSE_UNAUTHORIZED = 4401;
/** Close code after `version_mismatch` (PRT-004). */
export const CLOSE_VERSION_MISMATCH = 4426;
/** Close code when the daemon shuts down. */
export const CLOSE_GOING_AWAY = 1001;
/** How long a connection has to complete `system.hello` (DMN-184). */
export const HELLO_TIMEOUT_MS = 10_000;
/** Protocol versions `system.hello` accepts (PRT-032). */
export const SUPPORTED_PROTOCOLS = [PROTOCOL_VERSION];

/** What every connection of one daemon shares. */
export interface ConnectionContext {
  methods: MethodRegistry;
  topics: TopicRegistry;
  windows: Windows;
  /** Compares a token with the daemon's in constant time. */
  tokenMatches(token: string): boolean;
  /** `HelloResult` without `protocol`, `connection` and `methods` (the registry's, when the hello comes). */
  hello: Omit<HelloResult, "protocol" | "connection" | "methods">;
  /** Number of the next connection. */
  nextNumber(): number;
  /** Gives back the connection's unauthenticated permit. */
  releasePermit(): void;
  outboundLimitBytes: number;
  /** Counts a subscription to `topic` while it lasts when the topic is a thread's (PRT-025); `undefined` otherwise. */
  watch(topic: string, watching: boolean): ThreadWatch | undefined;
}

/** The data Bun keeps on each socket. */
export interface SocketData {
  connection: Connection | undefined;
  /** A socket of the desktop's DevTools relay (`/api/cdp`) instead of the protocol. */
  cdp?: CdpSocketData;
}

/** A decoded request. */
interface Request {
  id: string;
  method: string;
  params: unknown;
}

/** A live subscription: closing it stops its delivery and ends its watch. */
interface Subscribed {
  close(): void;
  watch: ThreadWatch | undefined;
}

/** One connection; a window once its hello succeeded. */
export class Connection implements WindowLink {
  readonly number: number;
  /** The `system.hello` client name, once authenticated. */
  #client: string | undefined;
  #helloTimer: ReturnType<typeof setTimeout> | undefined;
  #closed = false;
  /** Live subscriptions by topic. */
  readonly #subscriptions = new Map<string, Subscribed>();
  /** Subscribe and unsubscribe requests per topic: a subscription still being prepared yields to a later one. */
  readonly #requests = new Map<string, number>();
  #permit = true;

  constructor(
    private readonly socket: ServerWebSocket<SocketData>,
    private readonly context: ConnectionContext,
  ) {
    this.number = context.nextNumber();
    this.#helloTimer = setTimeout(() => this.#close(CLOSE_UNAUTHORIZED, "system.hello timed out"), HELLO_TIMEOUT_MS);
  }

  /** Handles one frame of the client. */
  receive(message: string | Buffer): void {
    if (this.#closed) return;
    if (this.#client === undefined) {
      this.#hello(message);
      return;
    }
    if (typeof message !== "string") {
      this.#respond("", { error: { code: "bad_request", message: "binary frames are not part of the protocol" } });
      return;
    }
    const request = decodeRequest(message);
    if ("error" in request) {
      this.#respond(request.id, request);
      return;
    }
    const { id, method, params } = request;
    try {
      switch (method) {
        case "system.hello":
          throw new RpcFailure("bad_request", "system.hello was already sent on this connection");
        case "subscribe":
          void this.#subscribe(id, params);
          return;
        case "unsubscribe": {
          const topic = new Params(method, params).string("topic");
          this.#requests.set(topic, (this.#requests.get(topic) ?? 0) + 1);
          this.#drop(topic);
          this.#respond(id, { result: {} });
          return;
        }
        case "watch":
          this.#watch(params);
          this.#respond(id, { result: {} });
          return;
        default:
          void this.#dispatch(id, method, params);
      }
    } catch (error) {
      this.#respond(id, { error: toErrorBody(error) });
    }
  }

  /** The socket closed: stops every subscription, gives back the permit if it still holds it, leaves the windows. */
  closed(): void {
    this.#closed = true;
    clearTimeout(this.#helloTimer);
    this.#releasePermit();
    for (const subscribed of this.#subscriptions.values()) Connection.#end(subscribed);
    this.#subscriptions.clear();
    if (this.#client !== undefined) this.context.windows.detach(this.number);
  }

  get connection(): number {
    return this.number;
  }

  get client(): string {
    return this.#client ?? "";
  }

  /** Sends a frame the daemon decided to send (a window request, a broadcast). */
  send(frame: string): void {
    if (!this.#closed) this.socket.send(frame);
  }

  /** Sends a transient frame of `topic` if this window follows it and is not behind. */
  transient(topic: string, frame: string): void {
    if (!this.#closed && this.#subscriptions.has(topic) && this.#fits(frame)) this.socket.send(frame);
  }

  follows(topic: string): boolean {
    return !this.#closed && this.#subscriptions.has(topic);
  }

  /** Closes the socket with `code`, as the daemon shutting down or refusing the client does. */
  close(code: number, reason: string): void {
    this.#close(code, reason);
  }

  #hello(message: string | Buffer): void {
    const request = typeof message === "string" ? decodeRequest(message) : undefined;
    let token: string;
    let protocol: number;
    let client: string;
    try {
      if (request === undefined || "error" in request || request.method !== "system.hello") throw new Error();
      const params = new Params(request.method, request.params);
      token = params.string("token");
      client = params.string("client");
      const version = params.raw("protocol");
      if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 0) throw new Error();
      protocol = version;
    } catch {
      this.#close(CLOSE_UNAUTHORIZED, "system.hello required");
      return;
    }
    const { id } = request;
    if (!this.context.tokenMatches(token)) {
      this.#respond(id, { error: { code: "unauthorized", message: "invalid token" } });
      this.#close(CLOSE_UNAUTHORIZED, "invalid token");
      return;
    }
    clearTimeout(this.#helloTimer);
    this.#releasePermit();
    if (!SUPPORTED_PROTOCOLS.includes(protocol)) {
      const error: ErrorBody = {
        code: "version_mismatch",
        message: `unsupported protocol version; supported: [${SUPPORTED_PROTOCOLS.join(", ")}]`,
        details: { supported: SUPPORTED_PROTOCOLS },
      };
      this.#respond(id, { error });
      this.#close(CLOSE_VERSION_MISMATCH, "unsupported protocol version");
      return;
    }
    this.#client = client;
    const result: HelloResult = {
      ...this.context.hello,
      methods: this.context.methods.names(),
      protocol,
      connection: this.number,
    };
    this.#respond(id, { result });
    this.context.windows.attach(this);
  }

  async #subscribe(id: string, raw: unknown): Promise<void> {
    try {
      const params = new Params("subscribe", raw);
      const topic = params.string("topic");
      const since = params.optionalObject("since");
      let position: { epoch: string; seq: number } | undefined;
      if (since !== undefined) {
        const seq = since.raw("seq");
        if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 0) {
          throw params.invalid("`since.seq` must be a non-negative integer");
        }
        position = { epoch: since.string("epoch"), seq };
      }
      const watching = params.optionalBoolean("watch") ?? true;
      if (!watching && !topic.startsWith("thread/")) throw unwatchedTopic(topic);
      const request = (this.#requests.get(topic) ?? 0) + 1;
      this.#requests.set(topic, request);
      const source = await this.context.topics.open(topic);
      if (this.#closed) return;
      if (this.#requests.get(topic) !== request) {
        throw new RpcFailure("conflict", `a later request on \`${topic}\` superseded this subscription`);
      }
      // A new subscription replaces the previous one of the topic.
      this.#drop(topic);
      const subscription = source.subscribe(position, (frame) => this.#event(topic, frame));
      this.#subscriptions.set(topic, { close: subscription.close, watch: this.context.watch(topic, watching) });
      const response = this.#responseText(id, { result: subscription.result });
      const behind = this.socket.getBufferedAmount() > 0 && !this.#fits(response);
      this.socket.send(response);
      // Only a replay to send must fit: a large snapshot to an empty buffer stays a live subscription.
      const replaySize = subscription.replay.reduce((size, frame) => size + Buffer.byteLength(frame), 0);
      if (behind || (subscription.replay.length > 0 && !this.#fits(replaySize))) {
        this.#resync(topic);
        return;
      }
      for (const frame of subscription.replay) this.socket.send(frame);
    } catch (error) {
      this.#respond(id, { error: toErrorBody(error) });
    }
  }

  /** `watch` (PRT-223): whether the live subscription of a thread's topic watches the thread. */
  #watch(raw: unknown): void {
    const params = new Params("watch", raw);
    const topic = params.string("topic");
    const watching = params.optionalBoolean("watch");
    if (watching === undefined) throw params.invalid("`watch` must be a boolean");
    const subscribed = this.#subscriptions.get(topic);
    if (subscribed === undefined)
      throw new RpcFailure("not_found", `this connection is not subscribed to \`${topic}\``);
    if (subscribed.watch !== undefined) subscribed.watch.set(watching);
    else if (!watching && !topic.startsWith("thread/")) throw unwatchedTopic(topic);
  }

  /** Sends a live event of `topic`, or drops the topic when the frame does not fit. */
  #event(topic: string, frame: string): void {
    if (this.#fits(frame)) this.socket.send(frame);
    else this.#resync(topic);
  }

  /** Whether a frame (or `size` bytes) fits in the outbound buffer now. */
  #fits(frame: string | number): boolean {
    const size = typeof frame === "number" ? frame : Buffer.byteLength(frame);
    return this.socket.getBufferedAmount() + size <= this.context.outboundLimitBytes;
  }

  /** Drops `topic`, which the client fell behind on, and tells it to subscribe again. */
  #resync(topic: string): void {
    this.#drop(topic);
    const resync: ResyncRequired = { type: "resync_required", topic };
    this.socket.send(JSON.stringify(resync));
  }

  #drop(topic: string): void {
    const subscribed = this.#subscriptions.get(topic);
    if (subscribed === undefined) return;
    this.#subscriptions.delete(topic);
    Connection.#end(subscribed);
  }

  static #end(subscribed: Subscribed): void {
    subscribed.close();
    subscribed.watch?.close();
  }

  #releasePermit(): void {
    if (!this.#permit) return;
    this.#permit = false;
    this.context.releasePermit();
  }

  async #dispatch(id: string, method: string, params: unknown): Promise<void> {
    this.context.windows.touch(this.number);
    const call: CallContext = {
      client: this.client,
      connection: this.number,
      principal: { kind: "window", connection: this.number },
    };
    try {
      this.#respond(id, { result: await this.context.methods.call(method, params, call) });
    } catch (error) {
      this.#respond(id, { error: toErrorBody(error) });
    }
  }

  #respond(id: string, outcome: { result: unknown } | { error: ErrorBody }): void {
    if (this.#closed) return;
    this.socket.send(this.#responseText(id, outcome));
  }

  #responseText(id: string, outcome: { result: unknown } | { error: ErrorBody }): string {
    const response: Response =
      "error" in outcome
        ? { type: "response", id, ok: false, error: outcome.error }
        : { type: "response", id, ok: true, result: outcome.result };
    return JSON.stringify(response);
  }

  #close(code: number, reason: string): void {
    if (this.#closed) return;
    this.closed();
    this.socket.close(code, reason);
  }
}

/** The error of `watch: false` on a topic that is not a thread's (PRT-222, PRT-223). */
function unwatchedTopic(topic: string): RpcFailure {
  return new RpcFailure("bad_request", `only a thread's subscription can be kept without watching, not \`${topic}\``);
}

/** Decodes a request frame (port of `omfp_protocol::decode_request`); a failure keeps the request's id if it had one. */
function decodeRequest(text: string): Request | { id: string; error: ErrorBody } {
  const failure = (id: string, message: string) => ({ id, error: { code: "bad_request" as const, message } });
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    return failure("", `invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return failure("", "a request must be a JSON object");
  }
  const frame = value as Record<string, unknown>;
  const id = frame.id;
  if (typeof id !== "string") return failure("", "a request needs a string `id`");
  if (frame.type !== "request") return failure(id, 'expected `"type": "request"`');
  const method = frame.method;
  if (typeof method !== "string") return failure(id, "a request needs a string `method`");
  const params = frame.params ?? {};
  if (typeof params !== "object" || Array.isArray(params)) return failure(id, "`params` must be an object");
  return { id, method, params };
}
