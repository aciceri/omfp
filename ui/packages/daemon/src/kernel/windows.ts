/**
 * The connected windows (`KernelContext.windows`, DMN-1360): every connection that completed `system.hello` is linked
 * here, so that requests, broadcasts and transient frames reach it, but only one that reported its state (the window
 * reports the app sends, `widgets.report`, which call `setFocus`) counts as a window in `connections()`: the shell's
 * own connections (`omfp call`, the tray, the desktop shell's control connection) say hello and never report, so the
 * daemon never picks one to notify or to ask something. The daemon asks a window something with a `window_request` frame (`{ type: "window_request", id, request }`, PRT-124)
 * and the window answers with `windows.answer { requestId, answer }`; only the window a request went to may answer it,
 * and a window that goes fails its pending requests with `not_found`. A window's `lastActiveAt` moves with every
 * request it sends and when it gains focus: the window the user used last has the greatest. Its `focused` is what it
 * last reported through `setFocus` (a feature handling the window's reports calls it).
 */

import type { ServerFrame, WindowAnswer, WindowRequest, WindowRequestFrame } from "@omfp/protocol";
import { RpcFailure } from "../rpc.ts";
import type { CallContext, WindowInfo, WindowRegistry } from "./context.ts";
import { Params } from "./errors.ts";

/** What the registry needs of a connection. */
export interface WindowLink {
  readonly connection: number;
  readonly client: string;
  /** Sends a serialized frame. */
  send(frame: string): void;
  /** Sends a serialized `transient` frame of `topic` if the window follows it and is not behind. */
  transient(topic: string, frame: string): void;
  /** Whether the window is subscribed to `topic` now. */
  follows(topic: string): boolean;
}

interface Pending {
  connection: number;
  resolve(answer: WindowAnswer): void;
  reject(error: RpcFailure): void;
  timer: ReturnType<typeof setTimeout> | undefined;
}

/** The connected windows. */
export class Windows implements WindowRegistry {
  readonly #links = new Map<number, { link: WindowLink; info: WindowInfo; reported: boolean }>();
  readonly #pending = new Map<string, Pending>();
  readonly #closed = new Set<(connection: number) => void>();
  readonly #focus = new Set<(connection: number, focused: boolean) => void>();
  #next = 1;

  /** A window completed its hello. */
  attach(link: WindowLink): void {
    const now = Date.now();
    this.#links.set(link.connection, {
      link,
      info: { connection: link.connection, client: link.client, connectedAt: now, lastActiveAt: now, focused: false },
      reported: false,
    });
  }

  /** A window's connection closed: its pending requests fail, `onClosed` listeners hear it. */
  detach(connection: number): void {
    if (!this.#links.delete(connection)) return;
    for (const [id, pending] of this.#pending) {
      if (pending.connection !== connection) continue;
      this.#pending.delete(id);
      clearTimeout(pending.timer);
      pending.reject(new RpcFailure("not_found", `window ${connection} closed before answering`));
    }
    for (const listener of [...this.#closed]) listener(connection);
  }

  /** A window sent a request. */
  touch(connection: number): void {
    const entry = this.#links.get(connection);
    if (entry !== undefined) entry.info = { ...entry.info, lastActiveAt: Date.now() };
  }

  setFocus(connection: number, focused: boolean): void {
    const entry = this.#links.get(connection);
    if (entry === undefined) return;
    entry.reported = true;
    if (entry.info.focused === focused) return;
    entry.info = { ...entry.info, focused, ...(focused ? { lastActiveAt: Date.now() } : {}) };
    for (const listener of [...this.#focus]) listener(connection, focused);
  }

  onFocus(listener: (connection: number, focused: boolean) => void): () => void {
    this.#focus.add(listener);
    return () => {
      this.#focus.delete(listener);
    };
  }

  connections(): WindowInfo[] {
    return [...this.#links.values()].filter(({ reported }) => reported).map(({ info }) => info);
  }

  request(connection: number, request: WindowRequest, options: { timeoutMs?: number } = {}): Promise<WindowAnswer> {
    const entry = this.#links.get(connection);
    if (entry === undefined) return Promise.reject(new RpcFailure("not_found", `no window ${connection}`));
    const id = `w${this.#next++}`;
    const { promise, resolve, reject } = Promise.withResolvers<WindowAnswer>();
    const timer =
      options.timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            this.#pending.delete(id);
            reject(new RpcFailure("internal", `window ${connection} did not answer within ${options.timeoutMs} ms`));
          }, options.timeoutMs);
    this.#pending.set(id, { connection, resolve, reject, timer });
    entry.link.send(JSON.stringify({ type: "window_request", id, request } satisfies WindowRequestFrame));
    return promise;
  }

  notify(connection: number, request: WindowRequest): boolean {
    const entry = this.#links.get(connection);
    if (entry === undefined) return false;
    const frame: WindowRequestFrame = { type: "window_request", id: `w${this.#next++}`, request };
    entry.link.send(JSON.stringify(frame));
    return true;
  }

  broadcast(frame: ServerFrame): void {
    const text = JSON.stringify(frame);
    for (const { link } of this.#links.values()) link.send(text);
  }

  onClosed(listener: (connection: number) => void): () => void {
    this.#closed.add(listener);
    return () => {
      this.#closed.delete(listener);
    };
  }

  /** Sends a serialized `transient` frame of `topic` to every window following it. */
  transient(topic: string, frame: string): void {
    for (const { link } of this.#links.values()) link.transient(topic, frame);
  }

  follows(connection: number, topic: string): boolean {
    return this.#links.get(connection)?.link.follows(topic) ?? false;
  }

  /** `windows.answer`: the answer of the window a request went to. */
  answer(raw: unknown, call: CallContext): Record<string, never> {
    const params = new Params("windows.answer", raw);
    const requestId = params.string("requestId");
    const answer = params.raw("answer");
    if (typeof answer !== "object" || answer === null || !("kind" in answer) || typeof answer.kind !== "string") {
      throw params.invalid("`answer` must be an object with a `kind`");
    }
    const pending = this.#pending.get(requestId);
    // Only the window a request went to answers it (PRT-124).
    if (pending === undefined || call.connection !== pending.connection) {
      throw new RpcFailure("not_found", `no window request \`${requestId}\` for this window`);
    }
    this.#pending.delete(requestId);
    clearTimeout(pending.timer);
    pending.resolve(answer as WindowAnswer);
    return {};
  }
}
