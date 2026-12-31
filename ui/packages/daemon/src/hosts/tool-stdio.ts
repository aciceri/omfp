/** A local MCP server. Discovery supports both the July 2026 and initialize-based clients (DMN-1737). */
import { isObject } from "@omfp/core";
import { readFrames } from "../native/frames.ts";

function setting(name: string) {
  const value = process.env[name];
  if (!value) throw new Error("Missing OMFP session. Start this tool server through a configured harness.");
  return value;
}
const unix = setting("OMFP_TOOL_SOCKET");
const key = setting("OMFP_TOOL_KEY");
const running = new Map<string | number, AbortController>();
const versions = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const serverInfo = { name: "omfp", version: "1" };
const capabilities = { tools: {} };
const send = (id: string | number, payload: unknown) =>
  console.log(JSON.stringify({ jsonrpc: "2.0", id, ...(isObject(payload) ? payload : {}) }));
async function handle({ method, params, id }: Record<string, unknown>) {
  if (typeof id !== "string" && typeof id !== "number") {
    if (
      method === "notifications/cancelled" &&
      isObject(params) &&
      (typeof params.requestId === "number" || typeof params.requestId === "string")
    )
      running.get(params.requestId)?.abort();
    return;
  }
  const fail = (code: number, message: string) => send(id, { error: { code, message } });
  if (running.has(id) || running.size >= 16)
    return fail(-32600, "Repeated or excess request. Nothing ran. Wait for pending calls.");
  const reply = (result: unknown) => send(id, { result });
  switch (method) {
    case "server/discover":
      return reply({
        resultType: "complete",
        ttlMs: 0,
        cacheScope: "private",
        supportedVersions: ["2026-07-28"],
        serverInfo,
        capabilities,
      });
    case "initialize": {
      const version = isObject(params) ? params.protocolVersion : undefined;
      return reply({
        protocolVersion: typeof version === "string" && versions.includes(version) ? version : versions[0],
        serverInfo,
        capabilities,
      });
    }
    case "ping":
      return reply({});
    case "tools/list":
    case "tools/call":
      break;
    default:
      return fail(-32601, "Unsupported method. Choose a listed tool.");
  }
  const controller = new AbortController();
  running.set(id, controller);
  try {
    const path = method === "tools/list" ? "list" : "tools";
    const response = await fetch(`http://localhost/${path}`, {
      unix,
      method: "POST",
      body: JSON.stringify(params ?? {}),
      headers: { authorization: `Bearer ${key}` },
      signal: controller.signal,
      redirect: "error",
    });
    if (!response.ok) throw new Error("The agent no longer owns this local tool channel.");
    reply(await response.json());
  } catch {
    fail(-32603, "The session did not confirm the result. Inspect the workspace before retrying.");
  } finally {
    running.delete(id);
  }
}
const issue = await readFrames(Bun.stdin.stream(), 256 * 1024, (frame) => {
  if (frame.jsonrpc !== "2.0") return false;
  void handle(frame);
  return true;
});
for (const controller of running.values()) controller.abort();
if (issue) process.exitCode = 1;
