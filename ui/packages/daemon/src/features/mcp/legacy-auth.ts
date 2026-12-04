/**
 * The one import of MCP OAuth credentials from pi's default agent directory (DMN-1276). Up to omfp 0.4.11 the thread
 * hosts' pi did not see the daemon's `PI_CODING_AGENT_DIR` (a Bun worker does not see what the kernel sets in
 * `process.env`, DMN-1274), so a sign-in in a thread (`/mcp login`, the `omfp:mcp` widget's *Reauthorize*) and the
 * threads' token refreshes went to `mcp-auth.json` of pi's default directory (`PI_CODING_AGENT_DIR` of the daemon's
 * own environment, else `~/.pi/agent`), which the daemon's MCP client never read.
 *
 * On the first start with this import the daemon copies into its `<data>/pi-agent/mcp-auth.json` each server state
 * (pi's keys, `mcp__<server>|<url>`) its store lacks, or holds with an earlier `tokensExpireAt` (the source refreshed
 * it later), and writes `mcp-auth.imported` next to it, so later starts import nothing and a sign-out stays signed
 * out. The source file is only read.
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

/** The file marking the import as done, in the daemon's agent directory. */
export const IMPORTED_MARKER = "mcp-auth.imported";

/** pi's default agent directory for an environment whose `PI_CODING_AGENT_DIR` is `env` (pi's `getAgentDir`). */
export function piDefaultAgentDir(env: string | undefined, home = homedir()): string {
  if (env === undefined || env === "") return join(home, ".pi", "agent");
  if (env === "~") return home;
  if (env.startsWith("~/")) return join(home, env.slice(2));
  return resolve(env);
}

type States = Record<string, unknown>;

/** The states of an `mcp-auth.json`: `{}` when it is missing or empty, `undefined` when it is not a JSON object. */
function readStates(path: string): States | undefined {
  if (!existsSync(path)) return {};
  const text = readFileSync(path, "utf8");
  if (text.trim() === "") return {};
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as States) : undefined;
  } catch {
    return undefined;
  }
}

function expiry(state: unknown): number | undefined {
  if (typeof state !== "object" || state === null) return undefined;
  const value = (state as { tokensExpireAt?: unknown }).tokensExpireAt;
  return typeof value === "number" ? value : undefined;
}

/** Whether `incoming` should replace `kept` (missing, or tokens that expire earlier). */
function newer(incoming: unknown, kept: unknown): boolean {
  if (typeof incoming !== "object" || incoming === null) return false;
  if (kept === undefined) return true;
  const ours = expiry(kept);
  const theirs = expiry(incoming);
  return ours !== undefined && theirs !== undefined && theirs > ours;
}

/**
 * Imports once the MCP credentials of `from` (pi's default agent directory) into `agentDir` (the daemon's); answers
 * the keys it imported. Nothing happens when `from` is `agentDir`, when the import was done before, or when either
 * store is not a JSON object (both left as they are, the import tried again at the next start). The daemon calls it
 * with its data directory claimed (`startDaemon`), so no other daemon writes the store meanwhile.
 */
export function importLegacyMcpAuth(from: string, agentDir: string): string[] {
  const marker = join(agentDir, IMPORTED_MARKER);
  if (resolve(from) === resolve(agentDir) || existsSync(marker)) return [];
  const target = join(agentDir, "mcp-auth.json");
  const kept = readStates(target);
  if (kept === undefined) return [];
  const legacy = readStates(join(from, "mcp-auth.json"));
  if (legacy === undefined) return [];
  const imported = Object.keys(legacy).filter((key) => newer(legacy[key], kept[key]));
  mkdirSync(agentDir, { recursive: true, mode: 0o700 });
  if (imported.length > 0) {
    for (const key of imported) kept[key] = legacy[key];
    writeFileSync(target, `${JSON.stringify(kept, null, 2)}\n`, { mode: 0o600 });
    chmodSync(target, 0o600);
  }
  writeFileSync(marker, `${JSON.stringify({ from, imported, at: new Date().toISOString() })}\n`, { mode: 0o600 });
  return imported;
}
