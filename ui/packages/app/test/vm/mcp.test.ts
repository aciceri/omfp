/** L0: the rows of `omfp:mcp` (UI-290..UI-292). */

import { describe, expect, test } from "bun:test";
import type { McpServer, McpServers } from "@omfp/protocol";
import { mcpRows, mcpStatus, pendingRestart, reauthPrompt, withTests } from "../../src/vm/mcp.ts";

function server(name: string, extra: Partial<McpServer> = {}): McpServer {
  return {
    name,
    transport: "stdio",
    target: `${name}-server --stdio`,
    source: { path: "/work/w1/.omp/mcp.json", workspacePath: ".omp/mcp.json", tool: "omp" },
    state: "configured",
    checkable: true,
    ...extra,
  };
}

function listing(servers: McpServer[], extra: Partial<McpServers> = {}): McpServers {
  return {
    workspaceId: "w1",
    threadId: "t1",
    running: true,
    projectConfig: "/work/w1/.omp/mcp.json",
    servers,
    ...extra,
  };
}

const SERVERS = [
  server("docs", { transport: "http", target: "https://docs.example/mcp", state: "connected", tools: 1 }),
  server("fs", { state: "failed", error: "ENOENT: no such file" }),
  server("old", { state: "disabled", checkable: false }),
  server("cursor", {
    checkable: false,
    source: { path: "/work/w1/.cursor/mcp.json", workspacePath: ".cursor/mcp.json", tool: "cursor" },
  }),
];

describe("mcpRows", () => {
  // spec: UI-290, UI-291, PRT-114
  test("marks, state, tools, error, source and the note of servers omp cannot check", () => {
    const rows = mcpRows(listing(SERVERS));
    expect(rows.map((row) => [row.name, row.mark, row.stateLabel, row.tools ?? null])).toEqual([
      ["docs", "done", "connected", "1 tool"],
      ["fs", "failed", "failed", null],
      ["old", "idle", "disabled", null],
      ["cursor", "idle", "configured", null],
    ]);
    expect(rows[1]?.error).toBe("ENOENT: no such file");
    expect(rows.map((row) => [row.source, row.openPath ?? null, row.origin])).toEqual([
      [".omp/mcp.json", ".omp/mcp.json", "omp"],
      [".omp/mcp.json", ".omp/mcp.json", "omp"],
      [".omp/mcp.json", ".omp/mcp.json", "omp"],
      [".cursor/mcp.json", ".cursor/mcp.json", "cursor"],
    ]);
    expect(rows.map((row) => row.note !== undefined)).toEqual([false, false, false, true]);
    expect(rows.map((row) => row.disabled)).toEqual([false, false, true, false]);
    expect(rows[0]?.transport).toBe("http");
  });

  // spec: UI-291
  test("what is checked turns into the spinner: every checkable server, or the one reconnected", () => {
    const marks = (pending: Parameters<typeof mcpRows>[1], extra: Partial<McpServers> = {}) =>
      mcpRows(listing(SERVERS, extra), pending).map((row) => row.mark);
    expect(marks({ kind: "check" })).toEqual(["running", "running", "idle", "idle"]);
    expect(marks({ kind: "check" }, { running: false })).toEqual(["done", "failed", "idle", "idle"]);
    expect(marks({ kind: "reconnect", name: "fs" })).toEqual(["done", "running", "idle", "idle"]);
    expect(marks({ kind: "reconnect", name: undefined }, { running: false })).toEqual([
      "running",
      "running",
      "idle",
      "idle",
    ]);
    const checking = mcpRows(listing(SERVERS), { kind: "check" });
    expect([checking[0]?.stateLabel, checking[0]?.tools, checking[1]?.error]).toEqual([
      "checking…",
      undefined,
      undefined,
    ]);
  });

  // spec: UI-290
  test("the status line says whose servers these are", () => {
    expect(mcpStatus(listing([]))).toBe("Checked by the thread's pi session.");
    expect(mcpStatus(listing([], { running: false }))).toBe("The thread is not running: its servers start with it.");
    expect(mcpStatus(listing([], { threadId: null, running: false }))).toBe(
      "No thread selected: the servers configured for this workspace, not started; Test starts them.",
    );
    expect(mcpRows(listing([server("x", { checkable: false })], { running: false }))[0]?.note).toBeUndefined();
  });

  // spec: UI-1151
  test("a server the thread's session is connecting spins with `connecting…`", () => {
    const rows = mcpRows(listing([server("slow", { state: "connecting" })]));
    expect(rows.map((row) => [row.mark, row.stateLabel])).toEqual([["running", "connecting…"]]);
  });

  // spec: UI-1150
  test("what mcp.test found replaces a server's state, with its tool names, until the listing is read again", () => {
    const tested = withTests(
      {},
      listing(
        [
          server("docs", { state: "connected", tested: true, tools: 2, toolNames: ["search", "read"] }),
          server("fs", { state: "failed", tested: true, error: "exit 3\nmissing token" }),
          server("old", { state: "disabled", checkable: false }),
          server("cursor", { checkable: false }),
        ],
        { threadId: null, running: false },
      ),
    );
    expect(Object.keys(tested)).toEqual(["docs", "fs"]);
    const rows = mcpRows(listing(SERVERS), undefined, tested);
    expect(rows.map((row) => [row.name, row.mark, row.stateLabel, row.tools ?? null, row.tested])).toEqual([
      ["docs", "done", "connected (tested)", "2 tools", true],
      ["fs", "failed", "failed (tested)", null, true],
      ["old", "idle", "disabled", null, false],
      ["cursor", "idle", "configured", null, false],
    ]);
    expect(rows[0]?.toolNames).toBe("search, read");
    expect(rows[1]?.error).toBe("exit 3\nmissing token");
    expect(rows.map((row) => row.testable)).toEqual([true, true, false, true]);
    // A test of one server spins that one with `testing…`.
    const testing = mcpRows(listing(SERVERS), { kind: "test", name: "fs" }, tested);
    expect(testing.map((row) => [row.mark, row.stateLabel])).toEqual([
      ["done", "connected (tested)"],
      ["running", "testing…"],
      ["idle", "disabled"],
      ["idle", "configured"],
    ]);
  });

  // spec: UI-1150
  test("servers named like Object's own properties are untested until mcp.test answers them", () => {
    const names = ["constructor", "toString", "__proto__"];
    const rows = mcpRows(listing(names.map((name) => server(name))));
    expect(rows.map((row) => [row.name, row.stateLabel, row.tested])).toEqual(
      names.map((name) => [name, "configured", false]),
    );
    const tested = withTests({}, listing(names.map((name) => server(name, { state: "connected", tested: true }))));
    expect(Object.keys(tested)).toEqual(names);
    const after = mcpRows(listing(names.map((name) => server(name))), undefined, tested);
    expect(after.map((row) => [row.name, row.stateLabel, row.tested])).toEqual(
      names.map((name) => [name, "connected (tested)", true]),
    );
  });

  // spec: UI-348
  test("enabled HTTP and SSE servers can be reauthorized with /mcp login <name>", () => {
    const servers = [
      ...SERVERS,
      server("events", { transport: "sse" }),
      server("off", { transport: "http", state: "disabled" }),
    ];
    expect(mcpRows(listing(servers)).map((row) => [row.name, row.reauthorizable])).toEqual([
      ["docs", true],
      ["fs", false],
      ["old", false],
      ["cursor", false],
      ["events", true],
      ["off", false],
    ]);
    expect(reauthPrompt("docs")).toBe("/mcp login docs");
  });
});

describe("pendingRestart", () => {
  // spec: UI-349, PRT-134
  test("a held-back restart is named by its reasons, and only an MCP reason shows it in omfp:mcp", () => {
    expect(pendingRestart(undefined)).toBeUndefined();
    expect(pendingRestart([])).toBeUndefined();
    const named = (reasons: Parameters<typeof pendingRestart>[0]) => {
      const restart = pendingRestart(reasons);
      return [restart?.label, restart?.mcp];
    };
    expect(named(["mcp_config"])).toEqual(["Reload to load MCP tools", true]);
    expect(named(["mcp_reauth", "mcp_config"])).toEqual(["Reload to load MCP tools", true]);
    expect(named(["login"])).toEqual(["Restart to load new models", false]);
    expect(named(["login", "mcp_reauth"])).toEqual(["Restart to load new models and MCP tools", true]);
  });
});
