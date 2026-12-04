/**
 * `mcp.test` (PRT-500, DMN-1341): starts one MCP server of a workspace from the daemon, with its config as a thread's
 * session would (pi's `McpServerConnection`: stdio or Streamable HTTP, `${VAR}` and `!command` values, the daemon's
 * OAuth credentials), waits for its `initialize` and `tools/list` answers at most `timeoutMs`, and stops it again. A
 * fresh connection each time, never the daemon's kept one (`mcp.tools`, `mcp.call`), so the test really starts it.
 */

import type { McpServerEntry } from "@earendil-works/pi-coding-agent";
import type { McpCredentialStore, PiMcp } from "./pi-mcp.ts";

/** What a test found: `connected` with the tools' names, or `failed` with why (a stdio server's stderr tail after). */
export type ProbeResult = { state: "connected"; toolNames: string[] } | { state: "failed"; error: string };

export interface ProbeOptions {
  entry: McpServerEntry;
  /** The workspace folder: a stdio server's relative `cwd` starts from it. */
  cwd: string;
  credentials: McpCredentialStore;
  log: object | undefined;
  timeoutMs: number;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Starts the server of `options.entry`, lists its tools and stops it. */
export async function probeServer(mcp: PiMcp, options: ProbeOptions): Promise<ProbeResult> {
  const { entry, timeoutMs } = options;
  const seconds = timeoutMs / 1000;
  // The test's own deadline comes first; the entry's `timeout`, which bounds each request, a second later.
  const connection = new mcp.McpServerConnection({
    entry: { ...entry, config: { ...entry.config, timeout: seconds + 1 } },
    cwd: options.cwd,
    createTransport: mcp.createDefaultTransport,
    credentials: options.credentials,
    onTools: () => {},
    ...(options.log === undefined ? {} : { log: options.log }),
  });
  const { promise: late, resolve } = Promise.withResolvers<"late">();
  const timer = setTimeout(() => resolve("late"), timeoutMs);
  try {
    const outcome = await Promise.race([connection.getClient().then(() => "ready" as const), late]);
    if (outcome === "ready") {
      return { state: "connected", toolNames: connection.tools.map((tool) => tool.name) };
    }
    await connection.close();
    const tail = connection.stderrTail;
    const error = `no answer within ${seconds} s`;
    return { state: "failed", error: tail === undefined ? error : `${error}\n${tail}` };
  } catch (error) {
    // pi's message names a stdio server's stderr tail after the reason.
    return { state: "failed", error: connection.error ?? message(error) };
  } finally {
    clearTimeout(timer);
    await connection.close();
  }
}
