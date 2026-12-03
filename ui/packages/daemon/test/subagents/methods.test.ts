// The subagent methods of the protocol, through a real daemon (real thread and workspace hosts, the scripted model of
// `faux-subagents.ts`) and a protocol client: the roster of a running host, transcripts read by byte offset (also once
// the thread's host stopped), and what steering or cancelling nothing running answers.

import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isObject } from "@omfp/core";
import { threadTopic } from "@omfp/protocol";
import type { Client } from "../../../client/src/index.ts";
import { removeDir, type TestDaemon, testDaemon, until, within, client as wsClient } from "../kernel/support.ts";

const MODEL = { faux: new URL("./faux-subagents.ts", import.meta.url).pathname };

const running: TestDaemon[] = [];
const clients: Client[] = [];
const folders: string[] = [];

afterEach(async () => {
  for (const client of clients.splice(0)) client.close();
  for (const daemon of running.splice(0)) {
    await daemon.stop();
    removeDir(daemon);
  }
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

interface Page {
  messages: { role: string; content: unknown }[];
  nextByte: number;
  reset?: boolean;
}

function texts(page: Page): string[] {
  return page.messages.map((message) => {
    const content = Array.isArray(message.content) ? message.content : [];
    const text = content.map((block: { type?: string; text?: string }) => (block.type === "text" ? block.text : ""));
    return `${message.role}: ${text.join("")}`;
  });
}

// spec: PRT-392
// spec: PRT-393
// spec: PRT-394
test("thread.subagents lists a running host's subagents; transcripts read by offset, also after the host stopped", async () => {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "omfp-workspace-")));
  folders.push(folder);
  const daemon = await testDaemon({
    workspaces: [folder],
    threadHost: new URL("../../src/hosts/thread.ts", import.meta.url),
    workspaceHost: new URL("../../src/hosts/workspace.ts", import.meta.url),
    model: MODEL,
    timing: { deadlineMs: 5_000, heartbeatMs: 1_000, maxRestarts: 0, restartWindowMs: 60_000 },
  });
  running.push(daemon);
  const client = wsClient(daemon.daemon);
  clients.push(client);
  const [workspace] = (await client.call("workspaces.list", {})).workspaces;
  if (workspace === undefined) throw new Error("no workspace");

  const idle = await client.call("threads.create", { workspace: { id: workspace.id } });
  // A thread whose host never ran has no subagents, and asking does not start it.
  expect(await client.call("thread.subagents", { threadId: idle.id })).toEqual({ subagents: [] });
  await expect(client.call("thread.subagent_cancel", { threadId: idle.id, subagentId: "Alpha" })).rejects.toThrow(
    "no subagent `Alpha` is running",
  );

  const thread = await client.call("threads.create", { workspace: { id: workspace.id }, prompt: "spawn two" });
  client.subscribe(threadTopic(thread.id));
  await until(client, "both subagents to end and the parent to read them", (model) => {
    const state = model.thread(thread.id)?.state;
    if (state === undefined || !state.settled) return false;
    const ended = Object.values(state.subagents).filter((entry) => entry.lifecycle?.status === "completed");
    const last = state.transcript.at(-1)?.message;
    const text = Array.isArray(last?.content) ? JSON.stringify(last.content) : "";
    return ended.length === 2 && text.includes("parent saw 2");
  });

  const listed = (await client.call("thread.subagents", { threadId: thread.id })) as {
    subagents: { id: string; agent: string; status: string; task: string }[];
  };
  expect(listed.subagents.map(({ id, agent, status, task }) => ({ id, agent, status, task }))).toEqual([
    { id: "Alpha", agent: "task", status: "completed", task: "say alpha" },
    { id: "scout-2", agent: "scout", status: "completed", task: "say beta" },
  ]);
  await expect(
    client.call("thread.subagent_steer", { threadId: thread.id, subagentId: "Alpha", text: "late" }),
  ).rejects.toThrow("no subagent `Alpha` is running");
  await expect(
    client.call("thread.subagent_messages", { threadId: thread.id, subagentId: "../escape" }),
  ).rejects.toThrow("is not a subagent id");
  await expect(client.call("thread.subagent_messages", { threadId: thread.id, subagentId: "Nobody" })).rejects.toThrow(
    "has no subagent `Nobody`",
  );

  const first = (await client.call("thread.subagent_messages", { threadId: thread.id, subagentId: "Alpha" })) as Page;
  expect(texts(first)).toEqual(["user: say alpha", "assistant: alpha (shared context: true; search tools: true)"]);
  expect(first.reset).toBeUndefined();
  const next = (await client.call("thread.subagent_messages", {
    threadId: thread.id,
    subagentId: "Alpha",
    fromByte: first.nextByte,
  })) as Page;
  expect(next).toEqual({ messages: [], nextByte: first.nextByte });

  await client.call("thread.stop", { threadId: thread.id });
  expect(await client.call("thread.subagents", { threadId: thread.id })).toEqual({ subagents: [] });
  const after = (await client.call("thread.subagent_messages", {
    threadId: thread.id,
    subagentId: "Alpha",
    fromByte: first.nextByte + 1_000_000,
  })) as Page;
  expect(after.reset).toBe(true);
  expect(texts(after)).toEqual(texts(first));
  expect(after.nextByte).toBe(first.nextByte);
});

// spec: AGT-390
test("a thread host that goes away ends its running subagents and their task card", async () => {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "omfp-workspace-")));
  folders.push(folder);
  const daemon = await testDaemon({
    workspaces: [folder],
    threadHost: new URL("../../src/hosts/thread.ts", import.meta.url),
    workspaceHost: new URL("../../src/hosts/workspace.ts", import.meta.url),
    model: MODEL,
    timing: { deadlineMs: 5_000, heartbeatMs: 1_000, maxRestarts: 0, restartWindowMs: 60_000 },
  });
  running.push(daemon);
  const client = wsClient(daemon.daemon);
  clients.push(client);
  const [workspace] = (await client.call("workspaces.list", {})).workspaces;
  if (workspace === undefined) throw new Error("no workspace");
  const thread = await client.call("threads.create", { workspace: { id: workspace.id }, prompt: "spawn hung" });
  client.subscribe(threadTopic(thread.id));
  await until(client, "the subagent to run its endless eval", (model) => {
    const progress = model.thread(thread.id)?.state.subagents.Hung?.progress?.progress;
    return typeof progress?.currentToolIntent === "string" && progress.currentToolIntent.startsWith("omfp_eval");
  });
  await client.call("thread.stop", { threadId: thread.id });
  await until(client, "the subagent and its card to end", (model) => {
    const state = model.thread(thread.id)?.state;
    const card = state?.tools.find((run) => run.tool_call_id === "call_spawn");
    return state?.subagents.Hung?.lifecycle?.status === "aborted" && card?.background?.state === "cancelled";
  });
  const card = client.model.thread(thread.id)?.state.tools.find((run) => run.tool_call_id === "call_spawn");
  const details = isObject(card?.partial_result) ? card.partial_result.details : undefined;
  expect(isObject(details) ? details.results : undefined).toEqual([
    { id: "Hung", status: "aborted", aborted: true, exitCode: 1 },
  ]);
});

// spec: AGT-392
test("a subagent's background job ends in that subagent's session, never in its thread's", async () => {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "omfp-workspace-")));
  folders.push(folder);
  const daemon = await testDaemon({
    workspaces: [folder],
    threadHost: new URL("../../src/hosts/thread.ts", import.meta.url),
    workspaceHost: new URL("../../src/hosts/workspace.ts", import.meta.url),
    model: MODEL,
    timing: { deadlineMs: 5_000, heartbeatMs: 1_000, maxRestarts: 0, restartWindowMs: 60_000 },
  });
  running.push(daemon);
  const client = wsClient(daemon.daemon);
  clients.push(client);
  const [workspace] = (await client.call("workspaces.list", {})).workspaces;
  if (workspace === undefined) throw new Error("no workspace");
  const thread = await client.call("threads.create", { workspace: { id: workspace.id }, prompt: "spawn jobber" });
  client.subscribe(threadTopic(thread.id));
  let answer = "";
  await until(client, "the parent to read the subagent's result", (model) => {
    const state = model.thread(thread.id)?.state;
    const last = state?.transcript.at(-1)?.message;
    answer = last?.role === "assistant" ? JSON.stringify(last.content) : "";
    return state?.settled === true && answer.includes("parent saw 1");
  });
  expect(answer).toContain("job said: ");
  expect(answer).toContain("child-job");
  const transcript = client.model.thread(thread.id)?.state.transcript ?? [];
  expect(transcript.filter(({ message }) => message.role === "custom" && message.customType === "omfp_job")).toEqual(
    [],
  );
});

// spec: AGT-393
test("a subagent whose turn ended with its background job still running ends only once it read the job's end", async () => {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "omfp-workspace-")));
  folders.push(folder);
  const daemon = await testDaemon({
    workspaces: [folder],
    threadHost: new URL("../../src/hosts/thread.ts", import.meta.url),
    workspaceHost: new URL("../../src/hosts/workspace.ts", import.meta.url),
    model: MODEL,
    timing: { deadlineMs: 5_000, heartbeatMs: 1_000, maxRestarts: 0, restartWindowMs: 60_000 },
  });
  running.push(daemon);
  const client = wsClient(daemon.daemon);
  clients.push(client);
  const [workspace] = (await client.call("workspaces.list", {})).workspaces;
  if (workspace === undefined) throw new Error("no workspace");
  const thread = await client.call("threads.create", { workspace: { id: workspace.id }, prompt: "spawn leaver" });
  client.subscribe(threadTopic(thread.id));
  // The subagent's turn ended with the job running: its transcript says so, and it has not ended.
  // Changes are kept from here on, so none between two reads is missed.
  const changes = client.changes();
  const left = async () => {
    for (;;) {
      const page = (await client
        .call("thread.subagent_messages", {
          threadId: thread.id,
          subagentId: "Leaver",
        })
        .catch(() => undefined)) as Page | undefined;
      if (page !== undefined && texts(page).includes("assistant: left it running")) return;
      await changes.next();
    }
  };
  await within("the subagent to leave its job running", left());
  expect(client.model.thread(thread.id)?.state.subagents.Leaver?.lifecycle?.status).toBe("started");
  writeFileSync(join(folder, "go-leaver"), "");
  let answer = "";
  await until(client, "the parent to read the subagent's result", (model) => {
    const state = model.thread(thread.id)?.state;
    const last = state?.transcript.at(-1)?.message;
    answer = last?.role === "assistant" ? JSON.stringify(last.content) : "";
    return state?.settled === true && answer.includes("parent saw 1");
  });
  expect(answer).toContain("job said: Background job");
  expect(answer).toContain("leaver-out");
});
