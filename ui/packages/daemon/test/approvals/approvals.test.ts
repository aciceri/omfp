// Approvals (`pi/features/approvals.ts`, `features/approvals.ts`): a real thread host with a faux model that runs
// each prompt as a `bash` command, and a real workspace host whose `.omfp/init.ts` guards force pushes.

import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ServerFrame } from "@omfp/protocol";
import { RawSocket, removeDir, resultOf, type TestDaemon, testDaemon } from "../kernel/support.ts";

const SCRIPT = fileURLToPath(new URL("./faux-bash.ts", import.meta.url));
const GUARD = `export default function apply(ctx) {
  ctx.on("tool/before", ({ tool, args }) =>
    tool === "bash" && /git push --force\\b/.test(String(args?.command)) ? "deny" : undefined);
}
`;

let daemon: TestDaemon;
let socket: RawSocket;
let threadId: string;

beforeEach(async () => {
  daemon = await testDaemon({
    model: { faux: SCRIPT },
    threadHost: new URL("../../src/hosts/thread.ts", import.meta.url),
    workspaceHost: new URL("../../src/hosts/workspace.ts", import.meta.url),
    timing: { deadlineMs: 15_000, heartbeatMs: 500, maxRestarts: 3, restartWindowMs: 60_000 },
  });
  socket = await RawSocket.ready(daemon.daemon);
  const index = resultOf(await socket.request("subscribe", { topic: "index" })) as {
    state: { workspaces: { id: string; path: string }[] };
  };
  const workspace = index.state.workspaces.find(({ path }) => path === daemon.workspaces[0]);
  const created = resultOf(await socket.request("threads.create", { workspace: { id: workspace?.id } })) as {
    id: string;
  };
  threadId = created.id;
  resultOf(await socket.request("subscribe", { topic: `thread/${threadId}` }));
});

afterEach(async () => {
  socket.close();
  await daemon.stop();
  removeDir(daemon);
});

/** Sets the thread's approval mode as `threads.update` will (`rememberApprovalMode`). */
function setMode(mode: string): void {
  const db = new Database(join(daemon.dataDir, "omfp.sqlite"));
  db.query("INSERT OR REPLACE INTO thread_approvals (thread_id, mode) VALUES (?, ?)").run(threadId, mode);
  db.close();
}

/** The thread's events of `kind` received after frame `from`. */
function eventAfter(from: number, match: (event: { kind: string; [key: string]: unknown }) => boolean) {
  return socket.next("the thread event", (frame: ServerFrame) => {
    if (frame.type !== "event" || frame.topic !== `thread/${threadId}`) return false;
    return socket.frames.indexOf(frame) >= from && match(frame.event as { kind: string });
  });
}

/** Sends `command` and resolves with the agent's final text once it settled. */
async function run(command: string, answer?: (request: { id: string; method: string }) => unknown): Promise<string> {
  const from = socket.frames.length;
  resultOf(await socket.request("thread.prompt", { threadId, text: command }));
  if (answer !== undefined) {
    const asked = (await eventAfter(from, (event) => event.kind === "interaction")) as ServerFrame & {
      event: { request: { id: string; method: string } };
    };
    const request = asked.event.request;
    resultOf(
      await socket.request("interaction.respond", { threadId, interactionId: request.id, response: answer(request) }),
    );
  }
  await eventAfter(from, (event) => event.kind === "pi" && (event.event as { type: string }).type === "agent_settled");
  const state = resultOf(await socket.request("thread.state", { threadId })) as {
    transcript: { message: { role: string; content: { type: string; text?: string }[] } }[];
  };
  const last = state.transcript.findLast((entry) => entry.message.role === "assistant");
  return last?.message.content.map((part) => part.text ?? "").join("") ?? "";
}

// spec: DMN-952
test("yolo, the default, runs every tool without asking", async () => {
  expect(await run("echo hi")).toBe("ran: hi");
  expect(
    socket.frames.some((frame) => frame.type === "event" && (frame.event as { kind: string }).kind === "interaction"),
  ).toBe(false);
});

// spec: DMN-953
test("`write` asks before bash: a denial blocks the call, an approval runs it", async () => {
  setMode("write");
  expect(await run("echo no", () => ({ confirmed: false }))).toBe(
    "blocked: Denied: the user did not allow this tool call.",
  );
  expect(
    await run("echo yes", (request) => {
      expect(request.method).toBe("confirm");
      return { confirmed: true };
    }),
  ).toBe("ran: yes");
});

// spec: DMN-1719
test("only an answer that confirms allows the call: any other value of `confirmed` is a denial", async () => {
  setMode("write");
  for (const confirmed of ["no", "true", 1, null]) {
    expect(await run("echo maybe", () => ({ confirmed }))).toBe(
      "blocked: Denied: the user did not allow this tool call.",
    );
  }
});

// spec: DMN-954
test("`always-ask-cached` can allow a tool for the rest of the session", async () => {
  setMode("always-ask-cached");
  expect(await run("echo one", () => ({ value: "Allow bash for this session" }))).toBe("ran: one");
  expect(await run("echo two")).toBe("ran: two");
});

// spec: DMN-954
test("a tool allowed for the session asks again once the thread's mode changes", async () => {
  setMode("always-ask-cached");
  expect(await run("echo one", () => ({ value: "Allow bash for this session" }))).toBe("ran: one");
  setMode("write");
  expect(await run("echo two", () => ({ confirmed: false }))).toBe(
    "blocked: Denied: the user did not allow this tool call.",
  );
  setMode("always-ask-cached");
  expect(
    await run("echo three", (request) => {
      expect(request.method).toBe("select");
      return { value: "Allow" };
    }),
  ).toBe("ran: three");
});

// spec: DMN-954
test("switching away and back between calls forgets an allowance", async () => {
  const change = async (approvalMode: string) =>
    resultOf(await socket.request("threads.update", { threadId, approvalMode }));
  await change("always-ask-cached");
  expect(await run("echo one", () => ({ value: "Allow bash for this session" }))).toBe("ran: one");
  await change("write");
  await change("always-ask-cached");
  expect(await run("echo two", () => ({ value: "Deny" }))).toContain("Denied: the user did not allow");
});

// spec: DMN-955
test("a workspace's tool/before hook denies a force push, whatever the mode", async () => {
  mkdirSync(join(daemon.workspaces[0] ?? "", ".omfp"), { recursive: true });
  writeFileSync(join(daemon.workspaces[0] ?? "", ".omfp", "init.ts"), GUARD);
  const index = resultOf(await socket.request("subscribe", { topic: "index" })) as {
    state: { workspaces: { id: string; path: string }[] };
  };
  const workspaceId = index.state.workspaces.find(({ path }) => path === daemon.workspaces[0])?.id;
  resultOf(await socket.request("workspaces.reload_init", { workspaceId }));
  expect(await run("git push --force origin main")).toBe(
    "blocked: Denied: the workspace's tool/before hook refused it.",
  );
  expect(await run("echo fine")).toBe("ran: fine");
});
