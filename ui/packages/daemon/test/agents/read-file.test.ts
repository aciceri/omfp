// The kernel's `agents.read_file` (the thread host's reads of files a reader reads), called by the fake thread host's
// agent (`call <method> <params>`): a reader the workspace does not declare is not found, malformed params are refused.

import { afterAll, beforeAll, expect, test } from "bun:test";
import type { ServerFrame } from "@omfp/protocol";
import { RawSocket, removeDir, resultOf, type TestDaemon, testDaemon } from "../kernel/support.ts";

let daemon: TestDaemon;
let socket: RawSocket;
let threadId: string;

beforeAll(async () => {
  daemon = await testDaemon();
  socket = await RawSocket.ready(daemon.daemon);
  const index = resultOf(await socket.request("subscribe", { topic: "index" })) as {
    state: { workspaces: { id: string }[] };
  };
  const workspace = { id: index.state.workspaces[0]?.id ?? "" };
  threadId = (resultOf(await socket.request("threads.create", { workspace })) as { id: string }).id;
  resultOf(await socket.request("subscribe", { topic: `thread/${threadId}` }));
});

afterAll(async () => {
  socket.close();
  await daemon.stop();
  removeDir(daemon);
});

/** What the agent says after calling `method` with `params`. */
async function agentCalls(method: string, params: unknown): Promise<string> {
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

// spec: DMN-1242
test("a reader the workspace does not declare is not found; malformed params are refused", async () => {
  expect(await agentCalls("agents.read_file", { reader: "nope", path: "/w/a.zip" })).toBe(
    "error not_found: this workspace declares no file reader nope",
  );
  expect(await agentCalls("agents.read_file", { reader: "nope", path: "/w/a.zip", offset: "2" })).toBe(
    "error bad_request: invalid params for `agents.read_file`: `offset` must be a number",
  );
});
