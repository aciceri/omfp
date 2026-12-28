/**
 * A bounded bidirectional JSON RPC peer for native subprocesses (DMN-1731). Callbacks stay live during a request.
 * Closing the channel fails every unanswered request as uncertain. Never send provider diagnostics to the window.
 */
import { isObject } from "@omfp/core";
import { EFFECT_UNKNOWN } from "@omfp/protocol";
import { RpcFailure } from "../rpc.ts";
import { type Exit, type Invocation, openPipe } from "./pipe.ts";
import { temporary } from "./temporary.ts";

type Params = Record<string, unknown>;
export type Incoming = { readonly method: string; readonly params: Params; readonly id?: string | number };
interface Pending {
  resolve(result: Params): void | Promise<void>;
  reject(reason: unknown): void;
}
/** An ordinary reply has a deadline. An ACP prompt's reply ends the turn, possibly hours after acceptance (DMN-1823). */
type Deadline = number | { readonly acceptWithinMs: number; readonly turn: { readonly accepted: boolean } };

export function lost(stage: string, exit?: Exit) {
  return new RpcFailure(
    "thread_failed",
    "The agent connection ended without a receipt. The action may have run. Check the original session before retrying.",
    { ...EFFECT_UNKNOWN, stage, ...(exit ? { exit } : {}) },
  );
}

function notification(frame: Params): Incoming {
  const { method, id, params } = frame;
  if (typeof method !== "string" || (id !== undefined && typeof id !== "string" && typeof id !== "number"))
    throw lost("request");
  if (typeof id === "string" ? id.length > 1024 : id !== undefined && !Number.isSafeInteger(id))
    throw lost("request ID");
  if (Object.hasOwn(frame, "result") || Object.hasOwn(frame, "error")) throw lost("request and response");
  return { method, params: isObject(params) ? params : {}, ...(id === undefined ? {} : { id }) };
}

/**
 * One read can include both the turn receipt and many later notices before the awaiting caller wakes.
 * Keep wire order until the owner can check the turn ID. Never publish a refused turn (DMN-2117).
 */
export class EarlyNotifications {
  #db: ReturnType<typeof temporary> | undefined;

  push(frame: Incoming) {
    this.#db ??= temporary("early");
    this.#db.query("INSERT INTO early(frame) VALUES (?)").run(JSON.stringify(frame));
  }

  async drain(receive: (frame: Incoming) => void, waitForDelivery: Invocation["waitForDelivery"]) {
    if (!this.#db) return;
    using db = this.#db;
    this.#db = undefined;
    for (const row of db.query<{ frame: string }, []>("SELECT frame FROM early ORDER BY seq").iterate()) {
      const frame: unknown = JSON.parse(row.frame);
      if (!isObject(frame)) throw lost("queued notification");
      receive(notification(frame));
      const pause = waitForDelivery?.();
      if (pause) await pause;
    }
  }

  close() {
    this.#db?.close();
    this.#db = undefined;
  }
}

export function requests(
  invocation: Invocation,
  incoming: (frame: Incoming) => void,
  protocol: "app-server" | "jsonrpc" = "app-server",
  refusal?: (code: number) => RpcFailure | undefined,
) {
  const pending = new Map<number, Pending>();
  let next = 1;
  const pipe = openPipe(invocation, (frame) => {
    if (protocol === "jsonrpc" && frame.jsonrpc !== "2.0") throw lost("JSON-RPC version");
    const { method, id } = frame;
    if (typeof method === "string") {
      incoming(notification(frame));
      return;
    }
    if (typeof id !== "number") throw lost("response");
    const call = pending.get(id);
    if (!call) return;
    pending.delete(id);
    if (isObject(frame.error) && !Object.hasOwn(frame, "result")) {
      // A precondition or parameter rejection is definitive. An internal server error need not be.
      const reason = typeof frame.error.code === "number" ? refusal?.(frame.error.code) : undefined;
      if (reason) call.reject(reason);
      else if (frame.error.code === -32602 || frame.error.code === -32601)
        call.reject(
          new RpcFailure(
            "omp_error",
            "The native agent refused this request. Check the thread settings and try again.",
          ),
        );
      else call.reject(lost("remote error"));
    } else if (isObject(frame.result) && !Object.hasOwn(frame, "error")) return call.resolve(frame.result);
    else call.reject(lost("invalid response"));
  });
  void pipe.closed.then((exit) => {
    for (const call of pending.values()) call.reject(lost("receipt", exit));
    pending.clear();
  });
  return Object.freeze({
    get waiting() {
      return pending.size !== 0;
    },
    closed: pipe.closed,
    close: pipe.close,
    send: pipe.send,
    async ask(
      method: string,
      params: Params,
      deadline: Deadline = 8_000,
      onReceipt?: (result: Params) => Promise<void>,
    ): Promise<Params> {
      if (pending.size >= 32)
        throw new RpcFailure(
          "limit_reached",
          "The agent has too many open requests. This one was not sent. Wait for a reply.",
        );
      const id = next++;
      const call = Promise.withResolvers<Params>();
      const timer = setTimeout(
        () => {
          if (typeof deadline !== "number" && deadline.turn.accepted) return;
          if (pending.delete(id)) {
            call.reject(lost(method));
            void pipe.close();
          }
        },
        typeof deadline === "number" ? deadline : deadline.acceptWithinMs,
      );
      // A receipt can release earlier events. Drain them before reading the next frame, even when the
      // kernel needs time to catch up. The receipt already removed this request from pending (DMN-2119).
      pending.set(id, {
        reject: call.reject,
        resolve: onReceipt
          ? async (result) => {
              try {
                await onReceipt(result);
                call.resolve(result);
              } catch (error) {
                call.reject(error);
              }
            }
          : call.resolve,
      });
      try {
        pipe.send({ id, method, params, ...(protocol === "jsonrpc" && { jsonrpc: "2.0" }) });
        return await call.promise;
      } finally {
        pending.delete(id);
        clearTimeout(timer);
      }
    },
  });
}
