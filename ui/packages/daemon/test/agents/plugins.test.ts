// What the core gives plugins against the real kernel and hosts: `ctx.dataDir`, a named plugin's own folder per host
// that outlives reloads, and `agent/call`, told after each agent's call of a protocol method in the user host and in
// the agent's workspace host.

import { afterEach, expect, test } from "bun:test";
import { existsSync, readFileSync, watch } from "node:fs";
import { dirname, join } from "node:path";
import type { AgentCall } from "../../src/contracts.ts";
import { within } from "../kernel/support.ts";
import { type Agents, agents, callRaw, callTool, newThread } from "./support.ts";

const running: Agents[] = [];

afterEach(async () => {
  for (const a of running.splice(0)) await a.cleanup();
});

async function started(...args: Parameters<typeof agents>): Promise<Agents> {
  const a = await agents(...args);
  running.push(a);
  return a;
}

/**
 * The user's init file: a plugin `recorder` appending every `agent/call` it hears to `calls.jsonl` in its
 * `ctx.dataDir`, in both hosts; in workspaces also `counter.next` (a count kept in its folder) and `anon.dir` (what
 * the init file's own code gets of `ctx.dataDir`).
 */
const USER_INIT = `
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const recorder = {
  name: "recorder",
  apply(ctx) {
    const file = join(ctx.dataDir, "calls.jsonl");
    ctx.on("agent/call", (call) => appendFileSync(file, JSON.stringify(call) + "\\n"));
  },
};

const counter = {
  name: "counter",
  inject: ["omfp"],
  apply(ctx) {
    ctx.methods.define("counter.next", () => {
      const file = join(ctx.dataDir, "count");
      let count = 0;
      try { count = Number(readFileSync(file, "utf8")); } catch {}
      writeFileSync(file, String(count + 1));
      return { count: count + 1, dir: ctx.dataDir };
    });
  },
};

export default (ctx) => {
  ctx.plugin(recorder);
  ctx.plugin(counter);
  ctx.methods.define("anon.dir", () => {
    try { return ctx.dataDir; } catch (error) { return error.message; }
  });
};
`;

/** The calls `file` holds once `check` holds for them: read again at each change of its folder. */
async function callsOnce(file: string, check: (calls: AgentCall[]) => boolean): Promise<AgentCall[]> {
  const read = (): AgentCall[] =>
    existsSync(file)
      ? readFileSync(file, "utf8")
          .split("\n")
          .filter((line) => line !== "")
          .map((line) => JSON.parse(line) as AgentCall)
      : [];
  const { promise, resolve } = Promise.withResolvers<AgentCall[]>();
  const watcher = watch(dirname(file), () => {
    const calls = read();
    if (check(calls)) resolve(calls);
  });
  try {
    const calls = read();
    if (check(calls)) return calls;
    return await within(file, promise, () => JSON.stringify(read()));
  } finally {
    watcher.close();
  }
}

// spec: DMN-1223
test("a named plugin's ctx.dataDir is its own folder per workspace, made on first use and kept across reloads", async () => {
  const a = await started({}, { userInit: USER_INIT });
  const next = () => callRaw(a, "workspace.call", { workspaceId: a.workspaceId, method: "counter.next", params: {} });
  const dir = join(a.test.dataDir, "workspaces", a.workspaceId, "plugins", "counter");
  expect(await next()).toEqual({ count: 1, dir });
  expect(await next()).toEqual({ count: 2, dir });
  await a.client.call("workspaces.reload_init", { workspaceId: a.workspaceId });
  expect(await next()).toEqual({ count: 3, dir });
  expect(readFileSync(join(dir, "count"), "utf8")).toBe("3");
  // An init file's own code is no named plugin.
  expect(await callRaw(a, "workspace.call", { workspaceId: a.workspaceId, method: "anon.dir", params: {} })).toBe(
    "ctx.dataDir belongs to a named plugin: load one with ctx.plugin({ name, apply })",
  );
});

// spec: DMN-1224
test("agent/call tells the user host and the agent's workspace host each agent call, params cut, never a window's", async () => {
  const a = await started({}, { userInit: USER_INIT });
  const thread = await newThread(a);
  const target = await a.client.call("threads.create", { workspace: { id: a.workspaceId }, title: "target" });
  // A window's own call is not an agent's.
  await a.client.call("threads.update", { threadId: target.id, title: "by the user" });
  const long = "t".repeat(300);
  expect(
    (await callTool(a, thread, "omfp_call", { method: "threads.update", params: { threadId: target.id, title: long } }))
      .isError,
  ).toBe(false);
  expect(
    (await callTool(a, thread, "omfp_call", { method: "threads.archive", params: { threadId: "missing" } })).isError,
  ).toBe(true);

  const updates = (calls: AgentCall[]) =>
    calls.filter((call) => call.method === "threads.update" || call.method === "threads.archive");
  const expected = [
    {
      at: expect.any(Number),
      threadId: thread,
      client: `thread/${thread}`,
      method: "threads.update",
      params: { threadId: target.id, title: `${"t".repeat(200)}…` },
      error: null,
    },
    {
      at: expect.any(Number),
      threadId: thread,
      client: `thread/${thread}`,
      method: "threads.archive",
      params: { threadId: "missing" },
      error: "no thread `missing`",
    },
  ];
  const workspaceFile = join(a.test.dataDir, "workspaces", a.workspaceId, "plugins", "recorder", "calls.jsonl");
  expect(updates(await callsOnce(workspaceFile, (calls) => updates(calls).length >= 2))).toEqual(expected);
  const userFile = join(a.test.dataDir, "plugins", "recorder", "calls.jsonl");
  expect(updates(await callsOnce(userFile, (calls) => updates(calls).length >= 2))).toEqual(expected);
});
