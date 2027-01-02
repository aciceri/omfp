/**
 * One WebSocket connection (port of the Rust daemon's `server/connection.rs`): `system.hello` first, within
 * `HELLO_TIMEOUT_MS` (anything else closes with 4401; a wrong token answers `unauthorized` and closes with 4401; an
 * unsupported protocol answers `version_mismatch` and closes with 4426), then requests and topic subscriptions. Until
 * its token checked out the connection holds one of the daemon's unauthenticated permits (PRT-001).
 *
 * Requests run concurrently and may be answered out of order. A subscription's response is followed by its replayed
 * events, then its live ones, in `seq` order; a thread topic is first hydrated from its session file, and a later
 * `subscribe` or `unsubscribe` of the same topic supersedes one still waiting for that. A thread's subscription watches
 * the thread unless `watch: false` only keeps it (PRT-025, PRT-222); `watch { topic, watch }` changes that on the live
 * subscription, without a new snapshot (PRT-223). `subscribe.pending { request }` tells whether a `subscribe` of this
 * connection is still being prepared, its answer not written yet (PRT-631).
 *
 * Outbound frames are bounded by `outboundLimitBytes` (PRT-023): an event or a replay is sent only when the client's
 * lag plus the frame fits; otherwise the client has fallen behind, the topic is dropped with `resync_required` and the
 * connection stays open. Responses (snapshots included), `resync_required` and the daemon's own frames are always sent,
 * since the client waits for them, whatever their size: they are not the client falling behind, so the lag is what
 * the socket buffers minus what is left of them (PRT-630). A thread whose snapshot carries tens of megabytes of images
 * thus reaches the window whole while its other topics keep flowing, and a snapshot is never followed by a
 * `resync_required` that would only ask for it again. Bun's own backpressure limit is lifted by the daemon
 * (`backpressureLimit`), since past it Bun silently drops every frame, responses included. What the socket may buffer is
 * bounded instead by `bufferLimitBytes`: a frame is written while the socket buffers no more than that, so one frame
 * of any size always goes out, and a client that has more than that waiting is closed with `CLOSE_TOO_SLOW`, never left
 * waiting for a frame that was not sent; it reconnects and subscribes again (PRT-630). Sizes count what the socket
 * buffers: the frame with its WebSocket header (`wireSize`).
 */

import { type ErrorBody, type HelloResult, PROTOCOL_VERSION, type Response, type ResyncRequired } from "@omfp/protocol";
import type { ServerWebSocket } from "bun";
import { RpcFailure } from "../rpc.ts";
import type { CdpSocketData } from "./cdp-relay.ts";
import type { CallContext, MethodRegistry, TopicRegistry } from "./context.ts";
import { Params, toErrorBody } from "./errors.ts";
import { type Peer, PeerBridge } from "./peers.ts";
import type { ThreadWatch } from "./threads.ts";
import type { WindowLink, Windows } from "./windows.ts";

/** Close code of a connection that did not authenticate (PRT-001). */
export const CLOSE_UNAUTHORIZED = 4401;
/** Close code after `version_mismatch` (PRT-004). */
export const CLOSE_VERSION_MISMATCH = 4426;
/** Close code of a client that let more than `bufferLimitBytes` wait in its socket (PRT-630); it reconnects. */
export const CLOSE_TOO_SLOW = 1013;
/** Close code when the daemon shuts down. */
export const CLOSE_GOING_AWAY = 1001;
/** How long a connection has to complete `system.hello` (PRT-001). */
export const HELLO_TIMEOUT_MS = 10_000;
/** Protocol versions `system.hello` accepts (PRT-004). */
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
  /** What a socket may buffer before the daemon writes another frame to it, else it closes it (PRT-630). */
  bufferLimitBytes: number;
  inlineImages?(topic: string): ((key: string, value: unknown) => unknown) | undefined;
  /** Counts a subscription to `topic` while it lasts when the topic is a thread's (PRT-025); `undefined` otherwise. */
  watch(topic: string, watching: boolean): ThreadWatch | undefined;
}

/** The data Bun keeps on each socket. */
export interface SocketData {
  connection: Connection | undefined;
  /** A socket of the desktop's DevTools relay (`/api/cdp`) instead of the protocol. */
  cdp?: CdpSocketData;
  peer?: Peer;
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
  #bridge: PeerBridge | undefined;
  #imageUrls = false;
  #secretInput = false;
  #helloTimer: ReturnType<typeof setTimeout> | undefined;
  #closed = false;
  /** Live subscriptions by topic. */
  readonly #subscriptions = new Map<string, Subscribed>();
  /** The ids of the `subscribe` requests being prepared, until their answer is written (PRT-631). */
  readonly #preparing = new Set<string>();
  /** Subscribe and unsubscribe requests per topic: a subscription still being prepared yields to a later one. */
  readonly #requests = new Map<string, number>();
  #permit = true;
  /** Bytes handed to the socket so far. */
  #written = 0;
  /** Frames sent whatever the limit, by where they end in `#written`, while the socket may still buffer them. */
  #owed: { end: number; size: number }[] = [];

  constructor(
    private readonly socket: ServerWebSocket<SocketData>,
    private readonly context: ConnectionContext,
    private readonly peer?: Peer,
  ) {
    this.number = context.nextNumber();
    this.#helloTimer = setTimeout(() => this.#close(CLOSE_UNAUTHORIZED, "system.hello timed out"), HELLO_TIMEOUT_MS);
  }

  /** Handles one frame of the client. */
  receive(message: string | Buffer): void {
    if (this.#closed) return;
    if (this.#bridge) {
      // A repeated hello must never reach the upstream with a local token.
      if (typeof message === "string") {
        const request = decodeRequest(message);
        if (!("error" in request) && request.method === "system.hello") {
          this.#respond(request.id, {
            error: { code: "bad_request", message: "system.hello was already sent on this connection" },
          });
          return;
        }
      }
      this.#bridge.receive(message);
      return;
    }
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
        case "subscribe.pending": {
          const request = new Params(method, params).string("request");
          this.#respond(id, { result: { pending: this.#preparing.has(request) } });
          return;
        }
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
    this.#bridge?.dispose();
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

  get secretInput(): boolean {
    return this.#secretInput;
  }

  /** Sends a frame the daemon decided to send (a window request, a broadcast). */
  send(frame: string): void {
    if (!this.#closed) this.#write(frame, true);
  }

  /** Sends a transient frame of `topic` if this window follows it and is not behind. */
  transient(topic: string, frame: string): void {
    if (!this.#closed && this.#subscriptions.has(topic) && this.#fits(frame)) this.#write(frame, false);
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
      this.#imageUrls = params.optionalBoolean("imageUrls") ?? false;
      this.#secretInput = params.optionalBoolean("secretInput") ?? false;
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
    // A native peer connection authenticates exactly as above but belongs to the peer's windows,
    // never to this kernel's dispatch or subscriptions (PRT-634).
    if (this.peer) {
      if (this.peer.lifetime.signal.aborted) {
        this.#close(CLOSE_GOING_AWAY, "peer removed");
        return;
      }
      this.#bridge = new PeerBridge(
        this.peer,
        this.socket,
        this.context.bufferLimitBytes,
        (code, reason) => this.#close(code, reason),
        id,
        { client, protocol, imageUrls: this.#imageUrls, secretInput: this.#secretInput },
      );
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
    this.#preparing.add(id);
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
      this.#write(this.#responseText(id, { result: subscription.result }, this.#inlineImages(topic)), true);
      // Check the whole replay before writing it, without expanding an unbounded legacy image replay in memory.
      const replay: string[] = [];
      let replaySize = 0;
      for (const frame of subscription.replay) {
        const outgoing = this.#inlineFrame(topic, frame);
        replaySize += wireSize(Buffer.byteLength(outgoing));
        if (replaySize > this.context.outboundLimitBytes) break;
        replay.push(outgoing);
      }
      if (subscription.replay.length > 0 && !this.#fits(replaySize)) {
        this.#resync(topic);
        return;
      }
      for (const frame of replay) this.#write(frame, false);
    } catch (error) {
      this.#respond(id, { error: toErrorBody(error) });
    } finally {
      this.#preparing.delete(id);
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
  #inlineImages(topic: string): ((key: string, value: unknown) => unknown) | undefined {
    return this.#imageUrls ? undefined : this.context.inlineImages?.(topic);
  }

  #inlineFrame(topic: string, frame: string): string {
    const inline = frame.includes("/images/") ? this.#inlineImages(topic) : undefined;
    return inline === undefined ? frame : JSON.stringify(JSON.parse(frame), inline);
  }

  #event(topic: string, frame: string): void {
    frame = this.#inlineFrame(topic, frame);
    if (this.#fits(frame)) this.#write(frame, false);
    else this.#resync(topic);
  }

  /** Whether a frame (or `size` bytes) fits in the outbound buffer now, beside the client's lag. */
  #fits(frame: string | number): boolean {
    const size = typeof frame === "number" ? frame : wireSize(Buffer.byteLength(frame));
    return this.#lag() + size <= this.context.outboundLimitBytes;
  }

  /** What the socket buffers, less what is left of the frames sent whatever the limit (PRT-630). */
  #lag(): number {
    const buffered = this.socket.getBufferedAmount();
    const delivered = this.#delivered(buffered);
    const owed = this.#owed.reduce((sum, frame) => sum + Math.min(frame.size, frame.end - delivered), 0);
    return Math.max(0, buffered - owed);
  }

  /** The bytes the socket sent so far, given what it `buffered`; forgets the owed frames it sent whole. */
  #delivered(buffered: number): number {
    // The socket sends in order: what it buffers is the end of what it was handed.
    const delivered = this.#written - buffered;
    let sent = 0;
    while (sent < this.#owed.length && (this.#owed[sent]?.end ?? 0) <= delivered) sent++;
    if (sent > 0) this.#owed.splice(0, sent);
    return delivered;
  }

  /**
   * Hands a frame to the socket; `owed` when it is sent whatever the topics' limit. A client with more than
   * `bufferLimitBytes` waiting, or a frame the socket refused, closes the connection rather than leave the client
   * waiting for it (PRT-630).
   */
  #write(frame: string, owed: boolean): void {
    if (this.#closed) return;
    const buffered = this.socket.getBufferedAmount();
    if (buffered > this.context.bufferLimitBytes) {
      this.#close(CLOSE_TOO_SLOW, "the client reads too slowly");
      return;
    }
    const size = wireSize(Buffer.byteLength(frame));
    if (owed) {
      // A connection that only gets responses keeps no record of those already sent.
      this.#delivered(buffered);
      this.#owed.push({ end: this.#written + size, size });
    }
    this.#written += size;
    // Bun answers 0 for a frame it dropped.
    if (this.socket.send(frame) === 0) this.#close(CLOSE_TOO_SLOW, "the socket refused a frame");
  }

  /** Drops `topic`, which the client fell behind on, and tells it to subscribe again. */
  #resync(topic: string): void {
    this.#drop(topic);
    const resync: ResyncRequired = { type: "resync_required", topic };
    this.#write(JSON.stringify(resync), true);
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
    // Background index polls must not steal most-recently-active window selection.
    const poll =
      method === "user.call" &&
      typeof params === "object" &&
      params !== null &&
      "method" in params &&
      typeof params.method === "string" &&
      /^remote\.index\.[a-f0-9]{64}$/.test(params.method);
    if (!poll) this.context.windows.touch(this.number);
    const call: CallContext = {
      client: this.client,
      connection: this.number,
      principal: { kind: "window", connection: this.number },
    };
    try {
      const result = await this.context.methods.call(method, params, call);
      // A legacy client sees the same representation from the RPC as from its thread subscription (DMN-1697).
      const inline =
        !this.#imageUrls && method === "thread.state"
          ? this.#inlineImages(`thread/${new Params(method, params).string("threadId")}`)
          : undefined;
      if (!this.#closed) this.#write(this.#responseText(id, { result }, inline), true);
    } catch (error) {
      this.#respond(id, { error: toErrorBody(error) });
    }
  }

  #respond(id: string, outcome: { result: unknown } | { error: ErrorBody }): void {
    if (this.#closed) return;
    this.#write(this.#responseText(id, outcome), true);
  }

  #responseText(
    id: string,
    outcome: { result: unknown } | { error: ErrorBody },
    inline?: (key: string, value: unknown) => unknown,
  ): string {
    const response: Response =
      "error" in outcome
        ? { type: "response", id, ok: false, error: outcome.error }
        : { type: "response", id, ok: true, result: outcome.result };
    return JSON.stringify(response, inline);
  }

  #close(code: number, reason: string): void {
    if (this.#closed) return;
    this.closed();
    this.socket.close(code, reason);
  }
}

/** The bytes a text frame of `payload` bytes takes in the socket: the payload and the server's WebSocket header. */
export function wireSize(payload: number): number {
  return payload + (payload < 126 ? 2 : payload < 65_536 ? 4 : 10);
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
