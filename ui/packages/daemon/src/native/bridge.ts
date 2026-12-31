/**
 * One MCP helper per local session. The helper owns no daemon credentials. Only the worker holding this
 * socket can bind it to a live turn. Abort pending calls on withdrawal or retirement (DMN-1737).
 */
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { decode } from "@omfp/core";
import { readRequest, request } from "../capability.ts";
import { secret } from "../kernel/ids.ts";
import { RpcFailure } from "../rpc.ts";
import { type Invocation, invocation, tools } from "./tools.ts";

const toolCall = request("tools/call", invocation, decode.str);

const result = (text: string, isError = false) =>
  Response.json({ resultType: "complete", content: [{ type: "text", text }], ...(isError && { isError }) });
function failure(error: unknown) {
  const code = error instanceof RpcFailure ? error.code : "internal";
  switch (code) {
    case "conflict":
      return "The workspace or turn changed. Check the last result and read omfp_catalog before continuing.";
    case "bad_request":
      return "The tool did not accept these arguments. Check omfp_catalog and the tool schema.";
    case "unauthorized":
      return "The workspace policy or user did not allow this operation. Choose a permitted operation.";
    case "aborted":
      return "The tool call stopped. Inspect the result before retrying.";
    default:
      return "OMFP did not confirm the operation. It may have run. Inspect the workspace before repeating it.";
  }
}
export function openBridge(invoke: (request: Invocation, signal: AbortSignal) => Promise<string>) {
  // Keep the address below the macOS UNIX socket path limit even with a long TMPDIR.
  const dir = mkdtempSync("/tmp/omfp-tools-");
  const unix = join(dir, "socket"),
    token = secret();
  const listed = Promise.withResolvers<void>();
  let active: AbortController | undefined;
  let pending = 0;
  let closed = false;
  const start = () =>
    Bun.serve({
      unix,
      maxRequestBodySize: 256 * 1024,
      async fetch(request, server) {
        server.timeout(request, 0);
        if (closed || request.method !== "POST" || request.headers.get("authorization") !== `Bearer ${token}`)
          return new Response(null, { status: 403 });
        const path = new URL(request.url).pathname;
        if (path === "/list") {
          listed.resolve();
          return Response.json({ resultType: "complete", ttlMs: 0, cacheScope: "private", tools });
        }
        const turn = active;
        if (path !== "/tools" || !turn || turn.signal.aborted)
          return result("There is no active turn. Nothing ran.", true);
        if (pending >= 16)
          return result("Too many tool calls are waiting. Nothing ran. Let an earlier call finish.", true);
        pending++;
        try {
          const call = await request.json().then(
            (raw: unknown) => readRequest(toolCall, raw),
            () => undefined,
          );
          if (!call)
            return result("The tool call could not be read as JSON. Nothing ran. Check the message and retry.", true);
          const signal = AbortSignal.any([request.signal, turn.signal]);
          if (active !== turn || signal.aborted) return result("The turn ended. Nothing ran.", true);
          const text = await invoke(call, signal);
          if (active !== turn || signal.aborted)
            return result("The turn ended before delivery. Check the workspace.", true);
          if (Buffer.byteLength(text) > 1024 * 1024)
            return result("The result exceeds 1 MiB. The operation ran. Read a smaller result.", true);
          return result(text);
        } catch (error) {
          return result(failure(error), true);
        } finally {
          pending--;
        }
      },
    });
  let server: ReturnType<typeof start>;
  try {
    server = start();
  } catch {
    rmSync(dir, { recursive: true, force: true });
    throw new RpcFailure(
      "thread_failed",
      "Cannot open a private tool socket. No agent started. Check local temporary storage.",
    );
  }
  const config = Object.freeze({
    command: process.execPath,
    args: Object.freeze([fileURLToPath(new URL("../hosts/tool-stdio.ts", import.meta.url))]),
    env: Object.freeze({ OMFP_TOOL_SOCKET: unix, OMFP_TOOL_KEY: token }),
  });
  return {
    config,
    async ready(ms = 6000) {
      let timer: Timer | undefined;
      try {
        await Promise.race([
          listed.promise,
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () =>
                reject(
                  new RpcFailure(
                    "unsupported",
                    "The harness did not load the OMFP tools. No prompt was sent. Check the profile and local tool policy.",
                  ),
                ),
              ms,
            );
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    },
    enter(signal: AbortSignal) {
      if (closed || active || signal.aborted)
        throw new RpcFailure("conflict", "A single live turn is required. No tool channel opened. Check the session.");
      const turn = new AbortController();
      const leave = () => {
        signal.removeEventListener("abort", leave);
        if (active === turn) active = undefined;
        turn.abort();
      };
      signal.addEventListener("abort", leave, { once: true });
      active = turn;
      return leave;
    },
    async close() {
      if (closed) return;
      closed = true;
      active?.abort();
      try {
        await server.stop(true);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  };
}
export type Bridge = ReturnType<typeof openBridge>;
