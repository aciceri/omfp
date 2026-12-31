// A thread's tool list in the kernel (fake thread hosts): `threads.create { tools }` checked and stored with the
// thread, on its summary, handed to every start of its host (a restart, a new daemon), inherited by forks and children,
// and a `!command` taken as a message by a thread whose list has no `bash`.

import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CallError } from "../../../client/src/index.ts";
import { narrowTools } from "../../src/agent/harness.ts";
import type { KernelContext } from "../../src/kernel/context.ts";
import { toolAllowlist } from "../../src/pi/tool-names.ts";
import { within } from "../kernel/support.ts";
import { cleanup, client, messageEntry, started, workspaceIds, writeSession } from "./support.ts";

afterEach(cleanup);

/** The `code` of a failed call, and its message. */
async function failure(call: Promise<unknown>): Promise<{ code: string; message: string } | undefined> {
  const error = await call.catch((error: unknown) => error);
  if (!(error instanceof CallError) || error.failure.kind !== "daemon") return undefined;
  return { code: error.failure.error.code, message: error.failure.error.message };
}

/** The texts of the fake thread's assistant replies, once one starts with `prefix`; that reply's text. */
async function reply(kernel: KernelContext, threadId: string, prefix: string, count = 1): Promise<string> {
  const thread = kernel.threads.require(threadId);
  const replies = () =>
    thread.state.transcript.flatMap(({ message }) =>
      message.role !== "assistant"
        ? []
        : (message.content ?? []).flatMap((block) =>
            block.type === "text" && block.text?.startsWith(prefix) ? [block.text] : [],
          ),
    );
  const { promise, resolve } = Promise.withResolvers<void>();
  const check = () => {
    if (replies().length >= count) resolve();
  };
  const stop = kernel.threads.onThreadEvent(threadId, check);
  check();
  await within(`the reply "${prefix}…"`, promise).finally(stop);
  return replies()[count - 1] ?? "";
}

// spec: AGT-500
test("threads.create takes exact names of known tools, drops duplicates, and refuses anything else", async () => {
  const { test: daemon } = await started();
  const user = client(daemon);
  const [workspaceId] = await workspaceIds(user);
  const workspace = { id: workspaceId ?? "" };
  const created = await user.call("threads.create", {
    workspace,
    tools: ["read", "omfp_call", "read", "mcp__mail__search"],
  });
  expect(created.tools).toEqual(["read", "omfp_call", "mcp__mail__search"]);
  const before = (await user.call("threads.list", {})).threads.length;
  for (const tools of [["bsh"], ["*"], ["+read"], ["mcp__"], [3], "read"]) {
    const refused = await failure(user.call("threads.create", { workspace, tools } as never));
    expect(refused?.code).toBe("bad_request");
  }
  expect((await failure(user.call("threads.create", { workspace, tools: ["bsh"] })))?.message).toContain(
    "unknown tool `bsh`",
  );
  expect((await user.call("threads.list", {})).threads).toHaveLength(before);
});

// spec: AGT-500
test("a new workspace made for a refused thread goes with it, its folder too", async () => {
  const root = mkdtempSync(join(tmpdir(), "omfp-tools-root-"));
  try {
    const { test: daemon } = await started({ home: root });
    const user = client(daemon);
    const workspaces = (await user.call("workspaces.list", {})).workspaces.length;
    const threads = (await user.call("threads.list", {})).threads.length;
    const refused = await failure(
      user.call("threads.create", { workspace: { new: { name: "refused" } }, tools: ["bsh"] }),
    );
    // Refused by the tool check, which runs once the workspace exists: not by an earlier step.
    expect(refused).toMatchObject({ code: "bad_request" });
    expect(refused?.message).toContain("unknown tool `bsh`");
    expect((await user.call("workspaces.list", {})).workspaces).toHaveLength(workspaces);
    expect(existsSync(join(root, "refused"))).toBe(false);
    expect((await user.call("threads.list", {})).threads).toHaveLength(threads);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// spec: AGT-500
test("a refused list keeps the new workspace made for it once another thread adopted it", async () => {
  const root = mkdtempSync(join(tmpdir(), "omfp-tools-root-"));
  try {
    const { test: daemon } = await started({
      home: root,
      workspaceHost: new URL("../fixtures/adopting-workspace-host.ts", import.meta.url),
    });
    const user = client(daemon);
    // The unknown name makes the check wait for the new workspace's host, whose start makes a thread there.
    const refused = await failure(
      user.call("threads.create", { workspace: { new: { name: "adopted" } }, tools: ["bsh"] }),
    );
    expect(refused?.message).toContain("unknown tool `bsh`");
    const workspace = (await user.call("workspaces.list", {})).workspaces.find((known) => known.name === "adopted");
    expect(workspace?.path).toBe(realpathSync(join(root, "adopted")));
    expect(existsSync(join(root, "adopted"))).toBe(true);
    const threads = (await user.call("threads.list", {})).threads.filter((t) => t.workspaceId === workspace?.id);
    expect(threads.map((thread) => thread.title)).toEqual(["adopted at init"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// spec: AGT-500
test("the daemon refuses to run a declared tool outside the calling thread's list", async () => {
  const { test: daemon, kernel } = await started();
  const user = client(daemon);
  const [workspaceId] = await workspaceIds(user);
  const thread = await user.call("threads.create", { workspace: { id: workspaceId ?? "" }, tools: ["read"] });
  const params = { toolCallId: "call_1", name: "snapshot", args: {} };
  await user.call("thread.prompt", { threadId: thread.id, text: `call tools.run ${JSON.stringify(params)}` });
  expect(await reply(kernel, thread.id, "error ")).toStartWith("error unauthorized:");
});

// spec: PRT-490
test("ThreadSummary.tools is the thread's list, absent for a thread with every tool", async () => {
  const { test: daemon } = await started();
  const user = client(daemon);
  const [workspaceId] = await workspaceIds(user);
  const workspace = { id: workspaceId ?? "" };
  const none = await user.call("threads.create", { workspace, tools: [] });
  const all = await user.call("threads.create", { workspace, tools: null });
  expect(none.tools).toEqual([]);
  expect("tools" in all).toBe(false);
  const listed = (await user.call("threads.list", {})).threads;
  expect(listed.find((thread) => thread.id === none.id)?.tools).toEqual([]);
  expect(listed.find((thread) => thread.id === all.id)?.tools).toBeUndefined();
});

// spec: AGT-503
test("the list reaches every start of the thread's host: a restart and a new daemon's", async () => {
  const first = await started();
  const user = client(first.test);
  const [workspaceId] = await workspaceIds(user);
  const thread = await user.call("threads.create", {
    workspace: { id: workspaceId ?? "" },
    tools: ["read"],
    prompt: "host tools",
  });
  expect(await reply(first.kernel, thread.id, "host tools: ")).toBe('host tools: ["read"]');
  await user.call("thread.restart", { threadId: thread.id });
  // The restarted host's history starts the transcript over.
  await user.call("thread.prompt", { threadId: thread.id, text: "host tools" });
  expect(await reply(first.kernel, thread.id, "host tools: ")).toBe('host tools: ["read"]');
  // A thread with every tool starts its host without a list.
  const free = await user.call("threads.create", { workspace: { id: workspaceId ?? "" }, prompt: "host tools" });
  expect(await reply(first.kernel, free.id, "host tools: ")).toBe("host tools: null");

  user.close();
  await first.test.stop();
  const second = await started({}, first.test);
  const again = client(second.test);
  const kept = (await again.call("threads.list", {})).threads.find((summary) => summary.id === thread.id);
  expect(kept?.tools).toEqual(["read"]);
  await again.call("thread.prompt", { threadId: thread.id, text: "host tools" });
  expect(await reply(second.kernel, thread.id, "host tools: ")).toBe('host tools: ["read"]');
});

// spec: AGT-504
test("forks keep the list; a child gets the tools of its list its parent has, else its parent's", async () => {
  const { test: daemon, kernel } = await started();
  const user = client(daemon);
  const [workspaceId] = await workspaceIds(user);
  const parent = await user.call("threads.create", {
    workspace: { id: workspaceId ?? "" },
    tools: ["read", "omfp_call"],
    prompt: "hello",
  });
  await reply(kernel, parent.id, "echo: hello");
  // The fake host writes no session: the fork copies one written by hand.
  writeSession(kernel.threads.require(parent.id).sessionDir, "2026-01-01_s.jsonl", "S", [
    messageEntry("u1", null, { role: "user", content: "hello" }),
  ]);
  const fork = await user.call("threads.fork", { threadId: parent.id });
  expect(fork.tools).toEqual(["read", "omfp_call"]);
  // The parent's agent makes children through `threads.create { parentThreadId }`.
  const make = async (tools: string[] | undefined, count: number) => {
    const params = { parentThreadId: parent.id, ...(tools === undefined ? {} : { tools }) };
    await user.call("thread.prompt", { threadId: parent.id, text: `call threads.create ${JSON.stringify(params)}` });
    const text = await reply(kernel, parent.id, "{", count);
    return JSON.parse(text) as { id: string; tools?: string[] };
  };
  expect((await make(["read", "bash"], 1)).tools).toEqual(["read"]);
  expect((await make(undefined, 2)).tools).toEqual(["read", "omfp_call"]);
});

// spec: AGT-504
test("a task child's session gets its agent kind's tools that its thread's list has", () => {
  const init = { tools: ["read", "grep", "task"], agent: { name: "scout", prompt: "", tools: ["read", "bash"] } };
  expect(toolAllowlist(init as never)).toEqual(["read"]);
  expect(toolAllowlist({ tools: ["read"], agent: { name: "task", prompt: "", tools: null } } as never)).toEqual([
    "read",
  ]);
  expect(toolAllowlist({ agent: { name: "scout", prompt: "", tools: ["read"] } } as never)).toBeUndefined();
  expect(narrowTools(["read", "bash"], ["read"])).toEqual(["read"]);
  expect(narrowTools(null, ["read"])).toEqual(["read"]);
  expect(narrowTools(["bash"], null)).toEqual(["bash"]);
  expect(narrowTools(null, null)).toBeNull();
  const inputs = ["read", "bash"];
  const child = narrowTools(inputs, ["read"]);
  const copy = narrowTools(null, inputs);
  inputs.splice(0, 2);
  expect(copy).toEqual(["read", "bash"]);
  expect(child).toEqual(["read"]);
  expect(Object.isFrozen(copy)).toBe(true);
  expect(Object.isFrozen(child)).toBe(true);
});

// spec: AGT-505
test("a thread whose list has no bash takes a !command as a message and refuses thread.bash", async () => {
  const { test: daemon, kernel } = await started();
  const user = client(daemon);
  const [workspaceId] = await workspaceIds(user);
  const workspace = { id: workspaceId ?? "" };
  const bare = await user.call("threads.create", { workspace, tools: ["read"] });
  const sent = await user.call("thread.prompt", { threadId: bare.id, text: "!touch pwned" });
  expect(sent.agentInvoked).toBe(true);
  expect(await reply(kernel, bare.id, "echo: ")).toBe("echo: !touch pwned");
  const refused = await failure(user.call("thread.bash", { threadId: bare.id, command: "touch pwned" }));
  expect(refused?.code).toBe("unauthorized");
  // With `bash` listed, `!command` stays the user's command.
  const shell = await user.call("threads.create", { workspace, tools: ["bash"] });
  expect(await failure(user.call("thread.bash", { threadId: shell.id, command: "true" }))).not.toMatchObject({
    code: "unauthorized",
  });
});
