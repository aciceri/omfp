// An agent ending its own thread's host through `omfp_call` (DMN-1078): archiving, deleting, stopping or restarting
// its own thread answers the call, the result reaches the model and its turn ends before the host goes.

import { afterEach, expect, test } from "bun:test";
import { until } from "../kernel/support.ts";
import { type Agents, agents, callTool, newThread, stateOf } from "./support.ts";

const running: Agents[] = [];

afterEach(async () => {
  for (const a of running.splice(0)) await a.cleanup();
});

async function started(): Promise<Agents> {
  const a = await agents();
  running.push(a);
  return a;
}

// spec: DMN-1078
test("an agent archiving its own thread gets the answer, then its host stops", async () => {
  const a = await started();
  const thread = await newThread(a);
  const result = await callTool(a, thread, "omfp_call", { method: "threads.archive", params: { threadId: thread } });
  expect(result).toMatchObject({ isError: false });
  expect(JSON.parse(result.text)).toEqual({});
  await until(a.client, "the archived thread's stopped host", (model) => {
    const summary = model.index.threads.get(thread);
    return summary?.archivedAt !== undefined && summary.process.state === "stopped";
  });
  expect(stateOf(a, thread).settled).toBe(true);
});

// spec: DMN-1078
test("an agent stopping its own thread gets the answer, then its host stops", async () => {
  const a = await started();
  const thread = await newThread(a);
  const result = await callTool(a, thread, "omfp_call", { method: "thread.stop", params: { threadId: thread } });
  expect(result).toMatchObject({ isError: false });
  expect(JSON.parse(result.text)).toEqual({ threadIds: [thread] });
  await until(a.client, "the stopped host", (model) => model.index.threads.get(thread)?.process.state === "stopped");
});

// spec: DMN-1078
test("an agent deleting its own thread gets the answer, then the thread goes", async () => {
  const a = await started();
  const thread = await newThread(a);
  const result = await callTool(a, thread, "omfp_call", { method: "threads.delete", params: { threadId: thread } });
  expect(result).toMatchObject({ isError: false });
  expect(JSON.parse(result.text)).toEqual({});
  await until(a.client, "the deleted thread", (model) => !model.index.threads.has(thread));
});

// spec: DMN-1078
test("an agent restarting its own thread gets the answer, and the thread works on", async () => {
  const a = await started();
  const thread = await newThread(a);
  const result = await callTool(a, thread, "omfp_call", { method: "thread.restart", params: { threadId: thread } });
  expect(result).toMatchObject({ isError: false });
  expect(JSON.parse(result.text)).toEqual({});
  const after = await callTool(a, thread, "omfp_call", { method: "workspaces.list" });
  expect(after).toMatchObject({ isError: false });
});
