// MCP through the whole daemon with its real hosts (a pi session on a scripted model): a thread's agent calls the
// workspace's stdio fixture server, then `thread.mcp_servers` and `thread.mcp_reconnect` report what its session made
// of the servers, an init file's declared server included; a config change restarts the idle thread with the new one.

import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpServers, ServerFrame } from "@omfp/protocol";
import { RawSocket, removeDir, resultOf, type TestDaemon, testDaemon, within } from "../kernel/support.ts";
import { FIXTURE, writeMcpConfig } from "./support.ts";

let folder: string;
let daemon: TestDaemon;
let socket: RawSocket;
let threadId: string;

beforeAll(async () => {
  folder = realpathSync(mkdtempSync(join(tmpdir(), "omfp-mcp-")));
  writeMcpConfig(folder, { fixture: FIXTURE, off: { command: "true", enabled: false } });
  mkdirSync(join(folder, ".omfp"));
  writeFileSync(
    join(folder, ".omfp", "init.ts"),
    `export default (ctx) => ctx.mcp.define("declared", ${JSON.stringify(FIXTURE)});\n`,
  );
  daemon = await testDaemon({
    workspaces: [folder],
    threadHost: new URL("../../src/hosts/thread.ts", import.meta.url),
    workspaceHost: new URL("../../src/hosts/workspace.ts", import.meta.url),
    model: { faux: new URL("./faux-mcp.ts", import.meta.url).pathname },
    // A pi session's first start in a worker loads pi: more than the fake hosts' deadline.
    timing: { deadlineMs: 15_000, heartbeatMs: 1_000, maxRestarts: 1, restartWindowMs: 60_000 },
  });
  socket = await RawSocket.ready(daemon.daemon);
  const listed = resultOf(await socket.request("workspaces.list", {})) as {
    workspaces: { id: string; path: string }[];
  };
  const workspace = listed.workspaces.find((found) => found.path === folder);
  // The thread starts once the init file's declarations reached the kernel.
  await within(
    "the declared server",
    (async () => {
      for (;;) {
        const servers = resultOf(
          await socket.request("workspaces.mcp_servers", { workspaceId: workspace?.id }),
        ) as McpServers;
        if (servers.servers.some((server) => server.name === "declared")) return;
      }
    })(),
  );
  const thread = resultOf(
    await socket.request("threads.create", { workspace: { id: workspace?.id }, prompt: "Echo hi" }),
  ) as { id: string };
  threadId = thread.id;
  resultOf(await socket.request("subscribe", { topic: `thread/${threadId}` }));
  await socket.next(
    "the thread to settle",
    (frame: ServerFrame) =>
      frame.type === "event" &&
      frame.topic === `thread/${threadId}` &&
      JSON.stringify(frame.event).includes('"type":"agent_settled"'),
  );
}, 30_000);

afterAll(async () => {
  socket.close();
  await daemon.stop();
  removeDir(daemon);
  rmSync(folder, { recursive: true, force: true });
});

// spec: PRT-431, DMN-1091, DMN-1096
test("a running thread's servers show what its session connected", async () => {
  const toolResult = socket.frames.some(
    (frame) => frame.type === "event" && JSON.stringify(frame.event).includes("echo: hi"),
  );
  expect(toolResult).toBe(true);

  const listed = resultOf(await socket.request("thread.mcp_servers", { threadId })) as McpServers;
  expect(listed).toMatchObject({ threadId, running: true });
  expect(listed.servers.map(({ name, state, tools }) => ({ name, state, tools }))).toEqual([
    { name: "fixture", state: "connected", tools: 2 },
    { name: "off", state: "disabled", tools: undefined },
    { name: "declared", state: "connected", tools: 2 },
  ]);
});

// spec: PRT-432, DMN-1093
test("thread.mcp_reconnect reconnects in the running session and answers the servers", async () => {
  const listed = resultOf(await socket.request("thread.mcp_reconnect", { threadId, name: "fixture" })) as McpServers;
  expect(listed.servers.find((server) => server.name === "fixture")).toMatchObject({ state: "connected", tools: 2 });
  const unknown = await socket.request("thread.mcp_reconnect", { threadId, name: "off" });
  expect(unknown.ok ? undefined : unknown.error.code).toBe("not_found");
});

// spec: PRT-432, DMN-1093
test("thread.mcp_reconnect keeps the session running and starts a stopped thread's", async () => {
  const before = socket.frames.length;
  const restarted = () =>
    socket.frames
      .slice(before)
      .some(
        (frame) =>
          frame.type === "event" &&
          frame.topic === `thread/${threadId}` &&
          JSON.stringify(frame.event).includes('"state":"running"'),
      );
  resultOf(await socket.request("thread.mcp_reconnect", { threadId }));
  expect(restarted()).toBe(false);

  resultOf(await socket.request("thread.stop", { threadId }));
  const listed = resultOf(await socket.request("thread.mcp_reconnect", { threadId })) as McpServers;
  expect(listed.running).toBe(true);
  expect(listed.servers.find((server) => server.name === "fixture")).toMatchObject({ state: "connected", tools: 2 });
});

/** The thread's servers once `check` holds for them. */
async function serversWhen(what: string, check: (servers: McpServers) => boolean): Promise<McpServers> {
  const polled = async () => {
    for (;;) {
      const servers = resultOf(await socket.request("thread.mcp_servers", { threadId })) as McpServers;
      if (check(servers)) return servers;
    }
  };
  return await within(what, polled());
}

// spec: DMN-1097
test("a config change restarts the idle thread, whose session then connects the new server", async () => {
  const before = socket.frames.length;
  writeFileSync(join(folder, ".mcp.json"), JSON.stringify({ mcpServers: { added: FIXTURE } }));

  await socket.next("the thread to restart", (frame: ServerFrame) => {
    if (frame.type !== "event" || frame.topic !== `thread/${threadId}`) return false;
    return socket.frames.indexOf(frame) >= before && JSON.stringify(frame.event).includes('"state":"running"');
  });
  const listed = await serversWhen("the added server to connect", (servers) =>
    servers.servers.some((server) => server.name === "added" && server.state === "connected"),
  );
  expect(listed.servers.find((server) => server.name === "added")).toMatchObject({ source: { tool: "claude" } });
});
