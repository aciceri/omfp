/** DMN-1752. A bounded request to an operator-selected machine. Each path authenticates its own grants. */
import { timingSafeEqual } from "node:crypto";
import { decode } from "@omfp/core";
import type { HttpHandler } from "../kernel/context.ts";
import { reasonOf } from "../operator.ts";
import { RpcFailure } from "../rpc.ts";

const json = "application/json",
  headers = { "content-type": json, "cache-control": "no-store" };
const limit = 1024 * 1024;
const timeout = 8000;
async function body<T>(frame: Request | Response, parse: decode.Decoder<T>, signal: AbortSignal) {
  const length = Number(frame.headers.get("content-length"));
  const type = frame.headers.get("content-type")?.split(";")[0];
  if (type !== json || !frame.body || length < 1 || length > limit || !Number.isInteger(length) || signal.aborted)
    decode.fail();
  const stream = frame.body.getReader();
  const stop = () => void stream.cancel().catch(() => undefined);
  signal.addEventListener("abort", stop, { once: true });
  try {
    const bytes = new Uint8Array(length);
    let size = 0;
    for (;;) {
      const { done, value } = await stream.read();
      if (done) break;
      if (!value || size + value.length > length) decode.fail();
      bytes.set(value, size);
      size += value.length;
    }
    if (size !== length || signal.aborted) decode.fail();
    return parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
  } finally {
    signal.removeEventListener("abort", stop);
    stream.releaseLock();
  }
}

type Key = { readonly token: string };
export function bearer<T extends Key>(header: string | null, rules: () => readonly T[] | undefined) {
  if (!header || !/^Bearer [0-9a-f]{64}$/.test(header)) return;
  const token = Buffer.from(header.slice(7), "hex");
  return rules()?.find((r) => timingSafeEqual(token, Buffer.from(r.token, "hex")));
}

export function endpoint<Grant extends Key, Message>(
  route: string,
  authorise: (header: string | null) => Grant | undefined,
  parse: decode.Decoder<Message>,
  accept: (sender: Grant, request: Message) => object | undefined,
): HttpHandler {
  let active = 0;
  const refused = (status: number) => new Response(null, { status, headers });
  return async (req, rest) => {
    if (rest || req.method !== "POST" || req.headers.has("origin") || new URL(req.url).pathname !== route)
      return refused(404);
    if (active >= 16) return refused(503);
    active++;
    try {
      const header = req.headers.get("authorization");
      const sender = authorise(header);
      if (!sender) return refused(403);
      const signal = AbortSignal.any([req.signal, AbortSignal.timeout(timeout)]);
      const request = await body(req, parse, signal);
      if (JSON.stringify(sender) !== JSON.stringify(authorise(header))) return refused(403);
      const reply = accept(sender, request);
      return reply === undefined ? refused(403) : Response.json(reply, { headers });
    } catch (error) {
      return refused(error instanceof decode.Invalid || error instanceof SyntaxError ? 400 : 503);
    } finally {
      active--;
    }
  };
}

export async function post<Reply extends { readonly id: string }>(
  rule: Key & { readonly origin: string },
  route: string,
  request: { readonly id: string },
  parse: decode.Decoder<Reply>,
  operation: string,
  uncertain: string,
  parent?: AbortSignal,
): Promise<Reply> {
  const { id } = request;
  const payload = JSON.stringify(request);
  if (Buffer.byteLength(payload) > limit)
    throw new RpcFailure(
      "limit_reached",
      "This request exceeds the peer message limit. Nothing was sent. Reduce the input and start again.",
    );
  const signal = parent ? AbortSignal.any([parent, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout);
  let status: number | undefined;
  try {
    const response = await fetch(rule.origin + route, {
      method: "POST",
      body: payload,
      redirect: "error",
      signal,
      headers: { ...headers, authorization: `Bearer ${rule.token}`, "accept-encoding": "identity" },
    });
    status = response.status;
    if (status !== 200) decode.fail();
    const result = await body(response, parse, signal);
    if (result.id !== id) decode.fail();
    return result;
  } catch (error) {
    throw new RpcFailure("conflict", uncertain, {
      operation,
      status: status ?? null,
      reason: signal.aborted ? "interrupted" : reasonOf(error),
    });
  }
}
