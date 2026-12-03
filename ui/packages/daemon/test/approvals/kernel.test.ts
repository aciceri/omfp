// The kernel's side of approvals for agents (DMN-956): the fake thread host's `call <method> <params>` prompt makes
// its agent call a protocol method, and says the result or `error <code>: <message>`.

import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { join } from "node:path";
import type { ServerFrame } from "@omfp/protocol";
import { RawSocket, removeDir, resultOf, type TestDaemon, testDaemon } from "../kernel/support.ts";

let daemon: TestDaemon;
let socket: RawSocket;
let workspaceId: string;

beforeEach(async () => {
  daemon = await testDaemon();
  socket = await RawSocket.ready(daemon.daemon);
  const index = resultOf(await socket.request("subscribe", { topic: "index" })) as {
    state: { workspaces: { id: string }[] };
  };
  workspaceId = index.state.workspaces[0]?.id ?? "";
});

afterEach(async () => {
  socket.close();
  await daemon.stop();
  removeDir(daemon);
});

async function newThread(params: Record<string, unknown> = {}): Promise<string> {
  const created = resultOf(await socket.request("threads.create", { workspace: { id: workspaceId }, ...params })) as {
    id: string;
  };
  resultOf(await socket.request("subscribe", { topic: `thread/${created.id}` }));
  return created.id;
}

/** What the agent of `threadId` says after calling `method`. */
async function agentCalls(threadId: string, method: string, params: unknown): Promise<string> {
  const from = socket.frames.length;
  resultOf(await socket.request("thread.prompt", { threadId, text: `call ${method} ${JSON.stringify(params)}` }));
  await socket.next("the agent's answer", (frame: ServerFrame) => {
    if (frame.type !== "event" || frame.topic !== `thread/${threadId}` || socket.frames.indexOf(frame) < from)
      return false;
    const event = frame.event as { kind: string; event?: { type: string } };
    return event.kind === "pi" && event.event?.type === "agent_settled";
  });
  const state = resultOf(await socket.request("thread.state", { threadId })) as {
    transcript: { message: { role: string; content: { text?: string }[] } }[];
  };
  const last = state.transcript.findLast((entry) => entry.message.role === "assistant");
  return last?.message.content.map((part) => part.text ?? "").join("") ?? "";
}

function modeOf(threadId: string): string | undefined {
  const db = new Database(join(daemon.dataDir, "omfp.sqlite"), { readonly: true });
  const row = db
    .query<{ mode: string }, [string]>("SELECT mode FROM thread_approvals WHERE thread_id = ?")
    .get(threadId);
  db.close();
  return row?.mode;
}

// spec: DMN-956
test("an agent cannot set approval modes, and a thread it creates keeps its creator's", async () => {
  const thread = await newThread({ approvalMode: "always-ask" });
  expect(await agentCalls(thread, "threads.update", { threadId: thread, approvalMode: "yolo" })).toStartWith(
    "error unauthorized:",
  );
  expect(modeOf(thread)).toBe("always-ask");
  expect(
    await agentCalls(thread, "threads.create", { workspace: { id: workspaceId }, approvalMode: "yolo" }),
  ).toStartWith("error unauthorized:");
  const created = JSON.parse(await agentCalls(thread, "threads.create", { workspace: { id: workspaceId } })) as {
    id: string;
  };
  expect(modeOf(created.id)).toBe("always-ask");
  // The user can.
  resultOf(await socket.request("threads.update", { threadId: thread, approvalMode: "write" }));
  expect(modeOf(thread)).toBe("write");
});

// spec: DMN-956
test("an agent answers no dialog, and no card of another thread", async () => {
  const thread = await newThread();
  const other = await newThread();
  expect(
    await agentCalls(thread, "interaction.respond", {
      threadId: other,
      interactionId: "x",
      response: { confirmed: true },
    }),
  ).toStartWith("error unauthorized:");
  expect(
    await agentCalls(thread, "interaction.respond", {
      threadId: thread,
      interactionId: "x",
      response: { confirmed: true },
    }),
  ).toStartWith("error unauthorized:");
  expect(
    await agentCalls(thread, "card.answer", { threadId: other, toolCallId: "x", answer: { kind: "cancel" } }),
  ).toStartWith("error unauthorized:");
  // Its own thread's card: past the check (nothing waits for it here).
  expect(
    await agentCalls(thread, "card.answer", { threadId: thread, toolCallId: "x", answer: { kind: "cancel" } }),
  ).not.toStartWith("error unauthorized:");
});
