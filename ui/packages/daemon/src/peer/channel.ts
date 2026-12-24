/** A bounded exchange over a trusted loopback forward or HTTPS. A peer key never authorizes a window (DMN-1752). */
import { decode } from "@omfp/core";
import type { HttpHandler } from "../kernel/context.ts";
import { ulid } from "../kernel/ids.ts";
import { reasonOf } from "../operator.ts";
import { RpcFailure } from "../rpc.ts";
import { authorise, type Receive, type Send } from "./enrollment.ts";
import { type Command, type Reply, RequestBody, ResponseBody } from "./protocol.ts";

export const route = "/api/swarm/v1";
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

export function channel(configDir: string | undefined, handle: (rule: Receive, cmd: Command) => Reply): HttpHandler {
  let active = 0;
  const refused = (status: number) => new Response(null, { status, headers });
  return async (req, rest) => {
    if (rest || req.method !== "POST" || req.headers.has("origin") || new URL(req.url).pathname !== route)
      return refused(404);
    if (active >= 16) return refused(503);
    active++;
    try {
      const header = req.headers.get("authorization");
      const sender = authorise(configDir, header);
      if (!sender) return refused(403);
      const signal = AbortSignal.any([req.signal, AbortSignal.timeout(timeout)]);
      const { id, source, project, command } = await body(req, RequestBody, signal);
      if (
        sender.source !== source ||
        sender.project !== project ||
        JSON.stringify(sender) !== JSON.stringify(authorise(configDir, header))
      )
        return refused(403);
      const reply = handle(sender, command);
      return Response.json(ResponseBody({ version: 1, id, reply }), { headers });
    } catch (error) {
      return refused(error instanceof decode.Invalid || error instanceof SyntaxError ? 400 : 503);
    } finally {
      active--;
    }
  };
}
export async function exchange(rule: Send, source: string, command: Command, parent?: AbortSignal): Promise<Reply> {
  const id = ulid();
  const payload = JSON.stringify(RequestBody({ version: 1, id, source, project: rule.project, command }));
  if (Buffer.byteLength(payload) > limit)
    throw new RpcFailure(
      "limit_reached",
      "This turn exceeds the peer message limit. Nothing was sent. Reduce the input and start again.",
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
    const result = await body(response, ResponseBody, signal);
    if (result.id !== id) decode.fail();
    return result.reply;
  } catch (error) {
    throw new RpcFailure(
      "conflict",
      "The worker response could not be confirmed. The outcome may be unknown. Inspect the assigned task before retrying.",
      { operation: command.action, status: status ?? null, reason: signal.aborted ? "interrupted" : reasonOf(error) },
    );
  }
}
