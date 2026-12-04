// The one import of the MCP credentials older versions' threads wrote to pi's default agent directory.

import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IMPORTED_MARKER, importLegacyMcpAuth, piDefaultAgentDir } from "../../src/features/mcp/legacy-auth.ts";
import { removeDir, testDaemon } from "../kernel/support.ts";

let root: string;
let legacy: string;
let agentDir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "omfp-legacy-auth-"));
  legacy = join(root, "home", ".pi", "agent");
  agentDir = join(root, "data", "pi-agent");
  mkdirSync(legacy, { recursive: true });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function write(dir: string, states: Record<string, unknown>): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "mcp-auth.json"), JSON.stringify(states));
}

function read(dir: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(dir, "mcp-auth.json"), "utf8")) as Record<string, unknown>;
}

const LINEAR = "mcp__linear|https://mcp.linear.app/mcp";
const SLACK = "mcp__slack|https://mcp.slack.com/mcp";
const GRAIN = "mcp__grain|https://api.grain.com/_/mcp";

const state = (token: string, tokensExpireAt?: number) => ({
  serverUrl: "https://example.net/mcp",
  tokens: { access_token: token, token_type: "Bearer" },
  ...(tokensExpireAt === undefined ? {} : { tokensExpireAt }),
});

// spec: DMN-1276
test("the first start imports the servers the daemon's store lacks or holds with older tokens, once", () => {
  write(legacy, { [LINEAR]: state("legacy-linear", 200), [SLACK]: state("legacy-slack", 100), [GRAIN]: state("g", 5) });
  write(agentDir, { [SLACK]: state("daemon-slack", 300), [GRAIN]: state("daemon-grain", 1) });
  const before = readFileSync(join(legacy, "mcp-auth.json"), "utf8");

  expect(importLegacyMcpAuth(legacy, agentDir).sort()).toEqual([GRAIN, LINEAR]);
  expect(read(agentDir)).toEqual({
    [LINEAR]: state("legacy-linear", 200),
    [SLACK]: state("daemon-slack", 300),
    [GRAIN]: state("g", 5),
  });
  expect(statSync(join(agentDir, "mcp-auth.json")).mode & 0o777).toBe(0o600);
  expect(readFileSync(join(legacy, "mcp-auth.json"), "utf8")).toBe(before);

  // A sign-out after the import stays signed out: later starts import nothing.
  write(agentDir, {});
  expect(importLegacyMcpAuth(legacy, agentDir)).toEqual([]);
  expect(read(agentDir)).toEqual({});
});

// spec: DMN-1276
test("without a legacy store the import only marks itself done; the same directory or a broken store imports nothing", () => {
  rmSync(legacy, { recursive: true });
  expect(importLegacyMcpAuth(legacy, agentDir)).toEqual([]);
  expect(existsSync(join(agentDir, IMPORTED_MARKER))).toBe(true);
  expect(existsSync(join(agentDir, "mcp-auth.json"))).toBe(false);

  const other = join(root, "other");
  write(other, { [LINEAR]: state("x") });
  expect(importLegacyMcpAuth(other, other)).toEqual([]);
  expect(existsSync(join(other, IMPORTED_MARKER))).toBe(false);

  const broken = join(root, "broken");
  mkdirSync(broken);
  writeFileSync(join(broken, "mcp-auth.json"), "not json");
  expect(importLegacyMcpAuth(other, broken)).toEqual([]);
  expect(readFileSync(join(broken, "mcp-auth.json"), "utf8")).toBe("not json");
  expect(existsSync(join(broken, IMPORTED_MARKER))).toBe(false);

  // A broken legacy store leaves the import pending until it is readable.
  mkdirSync(legacy, { recursive: true });
  writeFileSync(join(legacy, "mcp-auth.json"), "[1, 2]");
  expect(importLegacyMcpAuth(legacy, other)).toEqual([]);
  expect(existsSync(join(other, IMPORTED_MARKER))).toBe(false);
  write(legacy, { [SLACK]: state("s") });
  expect(importLegacyMcpAuth(legacy, other)).toEqual([SLACK]);
});

// spec: DMN-1276
test("the daemon imports once it holds its data directory; a second daemon refused it imports nothing", async () => {
  write(legacy, { [LINEAR]: state("legacy-linear") });
  const first = await testDaemon();
  const store = join(first.dataDir, "pi-agent");
  try {
    await expect(testDaemon({ legacyAgentDir: legacy }, first)).rejects.toThrow();
    expect(existsSync(join(store, "mcp-auth.json"))).toBe(false);
    expect(existsSync(join(store, IMPORTED_MARKER))).toBe(false);
  } finally {
    await first.stop();
  }
  const again = await testDaemon({ legacyAgentDir: legacy }, first);
  try {
    expect(read(store)).toEqual({ [LINEAR]: state("legacy-linear") });
  } finally {
    await again.stop();
    removeDir(again);
  }
});

// spec: DMN-1276
test("pi's default agent directory follows PI_CODING_AGENT_DIR, else ~/.pi/agent", () => {
  expect(piDefaultAgentDir(undefined, "/home/u")).toBe("/home/u/.pi/agent");
  expect(piDefaultAgentDir("", "/home/u")).toBe("/home/u/.pi/agent");
  expect(piDefaultAgentDir("~/agents/pi", "/home/u")).toBe("/home/u/agents/pi");
  expect(piDefaultAgentDir("/srv/pi", "/home/u")).toBe("/srv/pi");
});
