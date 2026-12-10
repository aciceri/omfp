/**
 * A tiny MCP server over stdio for the tests (newline-delimited JSON-RPC): it offers `echo` (answers `echo: <text>`,
 * with `structuredContent`) and `fail` (a tool failure, `isError: true`); any other tool is a JSON-RPC error -32602.
 * Run with `bun fixture-server.ts`; `PID_FILE` records its pid, and `PROCESS_IDENTITY_FILE` records its Linux
 * process identity at startup. `FIXTURE_MODE` makes it misbehave: `crash` writes a line to stderr and exits with 3 before
 * reading anything, `silent` reads and never answers, and `drop` exits once it answered `tools/list`.
 * `reject-initialize` rejects both handshakes; `reject-discovery` rejects only discovery, with a different stderr line.
 * `drop-after-fallback` rejects initialize, then connects through discovery and drops after `tools/list`.
 * `FIXTURE_PLAN` (with `PLAN_FILE`, where it counts its starts)
 * gives a mode per start instead, comma-separated, `ok` for none: the n-th start takes the n-th, later ones the last.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { captureLiveProcess } from "../fixtures/process-identity.ts";

/** This start's mode: `FIXTURE_PLAN`'s entry for it, else `FIXTURE_MODE`. */
function mode(): string | undefined {
  const plan = process.env.FIXTURE_PLAN?.split(",");
  const file = process.env.PLAN_FILE;
  if (plan === undefined || file === undefined) return process.env.FIXTURE_MODE;
  const started = existsSync(file) ? Number(readFileSync(file, "utf8")) : 0;
  writeFileSync(file, String(started + 1));
  return plan[Math.min(started, plan.length - 1)];
}

const MODE = mode();

const TOOLS = [
  {
    name: "echo",
    title: "Echo",
    description: "Says the text back.",
    inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
    annotations: { readOnlyHint: true },
  },
  { name: "fail", description: "Always fails.", inputSchema: { type: "object", properties: {} } },
];

function answer(id: unknown, result: unknown, then?: () => void): void {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`, then);
}

function refuse(id: unknown, code: number, message: string): void {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } })}\n`);
}

interface RpcRequest {
  id?: unknown;
  method?: string;
  params?: { protocolVersion?: string; name?: string; arguments?: { text?: string } };
}

function handle(request: RpcRequest): void {
  if (request.id === undefined) return;
  switch (request.method) {
    case "server/discover":
      if (MODE === "reject-initialize" || MODE === "reject-discovery") {
        process.stderr.write(`fixture: ${MODE}\n`, () =>
          refuse(request.id, -32601, "Method not found: server/discover"),
        );
        return;
      }
      answer(request.id, { supportedVersions: ["2026-07-28"], capabilities: { tools: {} } });
      return;
    case "initialize":
      if (MODE === "reject-initialize" || MODE === "drop-after-fallback") {
        refuse(request.id, -32602, "unsupported client capabilities");
        return;
      }
      answer(request.id, {
        protocolVersion: request.params?.protocolVersion ?? "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "fixture", version: "1.0.0" },
      });
      return;
    case "ping":
      answer(request.id, {});
      return;
    case "tools/list":
      answer(
        request.id,
        { tools: TOOLS },
        MODE === "drop" || MODE === "drop-after-fallback" ? () => process.exit(0) : undefined,
      );
      return;
    case "tools/call": {
      const name = request.params?.name;
      if (name === "echo") {
        const text = `echo: ${request.params?.arguments?.text ?? ""}`;
        answer(request.id, { content: [{ type: "text", text }], structuredContent: { text } });
      } else if (name === "fail") {
        answer(request.id, { content: [{ type: "text", text: "it failed" }], isError: true });
      } else {
        refuse(request.id, -32602, `unknown tool: ${name}`);
      }
      return;
    }
    default:
      refuse(request.id, -32601, `method not found: ${request.method}`);
  }
}

// Tells a test which process serves it.
if (process.env.PID_FILE) await Bun.write(process.env.PID_FILE, String(process.pid));
if (process.env.PROCESS_IDENTITY_FILE) {
  await Bun.write(process.env.PROCESS_IDENTITY_FILE, JSON.stringify(captureLiveProcess(process.pid)));
}
if (MODE === "crash") {
  process.stderr.write("fixture: BOOM_TOKEN is not set\n", () => process.exit(3));
  await new Promise(() => {});
}

let buffered = "";
for await (const chunk of Bun.stdin.stream()) {
  buffered += new TextDecoder().decode(chunk);
  let newline = buffered.indexOf("\n");
  while (newline >= 0) {
    const line = buffered.slice(0, newline).trim();
    buffered = buffered.slice(newline + 1);
    if (line !== "" && MODE !== "silent") handle(JSON.parse(line) as RpcRequest);
    newline = buffered.indexOf("\n");
  }
}
