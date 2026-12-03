/**
 * Messages between the kernel and its hosts (#396): each side of a `postMessage` port can call the other side's
 * handlers and get one answer per call, or send one-way notices. The kernel's calls carry a deadline (see
 * `supervisor.ts`); a host's calls to the kernel do not, since the kernel never runs agent code and answers in bounded
 * time.
 */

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
  | { rpc: "call"; id: number; method: string; params: unknown }
  | { rpc: "result"; id: number; ok: true; value: unknown }
  | { rpc: "result"; id: number; ok: false; error: RpcError }
  | { rpc: "notice"; name: string; payload: unknown };

/** The part of a `Worker` or of a worker's global scope the endpoint uses. */
export interface Port {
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

  constructor(private readonly port: Port) {}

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
    if (this.closed) return Promise.reject(new RpcFailure(this.closed.code, this.closed.message));
    const id = this.next++;
    const { promise, resolve, reject } = Promise.withResolvers<unknown>();
    const timer =
      deadlineMs === undefined
        ? undefined
        : setTimeout(() => {
            this.pending.delete(id);
            reject(new RpcFailure(DEADLINE, `${method} did not answer within ${deadlineMs} ms`));
          }, deadlineMs);
    this.pending.set(id, { resolve, reject, timer });
    this.port.postMessage({ rpc: "call", id, method, params } satisfies RpcFrame);
    return promise;
  }

  /** Sends a one-way notice. */
  notify(name: string, payload: unknown): void {
    if (this.closed) return;
    this.port.postMessage({ rpc: "notice", name, payload } satisfies RpcFrame);
  }

  /** Feeds one message of the port; returns `false` when it is no frame of this protocol. */
  receive(message: unknown): boolean {
    if (!isFrame(message)) return false;
    switch (message.rpc) {
      case "call":
        void this.answer(message.id, message.method, message.params);
        return true;
      case "result": {
        const pending = this.pending.get(message.id);
        if (!pending) return true;
        this.pending.delete(message.id);
        clearTimeout(pending.timer);
        if (message.ok) pending.resolve(message.value);
        else pending.reject(new RpcFailure(message.error.code, message.error.message, message.error.details));
        return true;
      }
      case "notice":
        this.notices.get(message.name)?.(message.payload);
        return true;
    }
  }

  /** Fails every pending call with `error` and refuses later ones. */
  close(error: RpcError = { code: CLOSED, message: "the other side is gone" }): void {
    this.closed = error;
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(new RpcFailure(error.code, error.message));
      this.pending.delete(id);
    }
  }

  private async answer(id: number, method: string, params: unknown): Promise<void> {
    const handler = this.handlers.get(method);
    let frame: RpcFrame;
    if (!handler) {
      frame = { rpc: "result", id, ok: false, error: { code: "not_found", message: `no method ${method}` } };
    } else {
      try {
        frame = { rpc: "result", id, ok: true, value: await handler(params) };
      } catch (error) {
        frame = { rpc: "result", id, ok: false, error: toRpcError(error) };
      }
    }
    if (this.closed) return;
    try {
      this.port.postMessage(frame);
    } catch (error) {
      // A result the structured clone refuses (a function, a class instance) fails this call, not the port.
      const message = `${method} answered a value that cannot cross the port: ${toRpcError(error).message}`;
      this.port.postMessage({ rpc: "result", id, ok: false, error: { code: "internal", message } } satisfies RpcFrame);
    }
  }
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

function isFrame(message: unknown): message is RpcFrame {
  return typeof message === "object" && message !== null && "rpc" in message;
}
