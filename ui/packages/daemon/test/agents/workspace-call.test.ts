// `ctx.call` against the real kernel: init files and evals reach the daemon's protocol methods with the workspace as
// principal, through the workspace host's `kernel.call`; methods for windows or for agents are refused.

import { afterEach, expect, test } from "bun:test";
import { threadTopic } from "@omfp/protocol";
import { until } from "../kernel/support.ts";
import { type Agents, agents, answer, callRaw, callTool, newThread } from "./support.ts";

const running: Agents[] = [];

afterEach(async () => {
  for (const a of running.splice(0)) await a.cleanup();
});

async function started(...args: Parameters<typeof agents>): Promise<Agents> {
  const a = await agents(...args);
  running.push(a);
  return a;
}

// spec: DMN-1200
test("an eval creates a thread with a first prompt through ctx.call", async () => {
  const a = await started();
  const thread = await newThread(a);
  const code = [
    `const created = await ctx.call("threads.create", {`,
    `  workspace: { id: ctx.omfp.workspaceId },`,
    `  title: "From an eval",`,
    `  prompt: "hello from an eval",`,
    `});`,
    `return created.id;`,
  ].join("\n");
  const result = await callTool(a, thread, "omfp_eval", { code, name: "spawn" });
  expect(result.isError).toBe(false);
  const createdId = JSON.parse(result.text) as string;
  await until(a.client, "the created thread", (model) => model.index.threads.get(createdId)?.title === "From an eval");
  a.client.subscribe(threadTopic(createdId));
  expect(await answer(a, createdId, "you said", 0)).toBe("you said hello from an eval");
});

// spec: DMN-1200, DMN-1201
test("an init file calls the daemon at startup; window-only and agent-only methods are unauthorized", async () => {
  const a = await started({
    ".omfp/init.ts": [
      `import type { Context } from "@omfp/daemon/workspace";`,
      `export default async (ctx: Context) => {`,
      `  const { workspaces } = await ctx.call("workspaces.list", {});`,
      `  const code = (error: { code?: string }) => error.code;`,
      `  const windowOnly = await ctx.call("widgets.report", { workspaceId: ctx.omfp.workspaceId, widgets: [] }).catch(code);`,
      `  const subscribe = await ctx.call("subscribe", { topic: "index" }).catch(code);`,
      `  const agentOnly = await ctx.call("agents.context", {}).catch(code);`,
      `  ctx.methods.define("seen", () => ({ names: workspaces.map((w) => w.id), windowOnly, subscribe, agentOnly }));`,
      `};`,
    ].join("\n"),
  });
  expect(await callRaw(a, "workspace.call", { workspaceId: a.workspaceId, method: "seen", params: {} })).toEqual({
    names: [a.workspaceId],
    windowOnly: "unauthorized",
    subscribe: "unauthorized",
    agentOnly: "unauthorized",
  });
});
