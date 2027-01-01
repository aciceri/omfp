// Subagents as child threads, through a real daemon (real thread and workspace hosts, the scripted model of
// `faux-subagents.ts`) and a protocol client: `task` creates child threads nested under their parent, `task_wait` and
// delivered messages bring their results back once, read-only children refuse what windows send them while agents
// may steer them, finished children are archived, the depth limit holds, and archiving a parent asks about running
// children.

import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isObject, type ThreadState } from "@omfp/core";
import { INDEX_TOPIC, type ThreadSummary, threadTopic } from "@omfp/protocol";
import { CallError, type Client, type ModelView, systemTimer } from "../../../client/src/index.ts";
import type { KernelContext } from "../../src/kernel/context.ts";
import { RpcFailure } from "../../src/rpc.ts";
import { cleanup, client as connect, started } from "../threads/support.ts";

// Every test starts a parent and its children, each a worker running pi.
setDefaultTimeout(60_000);

const MODEL = { faux: new URL("./faux-subagents.ts", import.meta.url).pathname };
/** A guard against a hung daemon: the test fails after it, it never waits for it. */
const GUARD_MS = 30_000;

afterEach(cleanup);

/** A daemon with real hosts on the scripted model; `init` is the first workspace's `.omfp/init.ts`. */
async function daemon(
  init?: string,
): Promise<{ kernel: KernelContext; user: Client; workspaceId: string; folder: string }> {
  const { test, kernel } = await started({
    threadHost: new URL("../../src/hosts/thread.ts", import.meta.url),
    workspaceHost: new URL("../../src/hosts/workspace.ts", import.meta.url),
    model: MODEL,
    timing: { deadlineMs: 10_000, heartbeatMs: 1_000, maxRestarts: 0, restartWindowMs: 60_000 },
  });
  const folder = test.workspaces[0] ?? "";
  const user = connect(test);
  user.subscribe(INDEX_TOPIC);
  const [workspace] = (await user.call("workspaces.list", {})).workspaces;
  if (workspace === undefined) throw new Error("no workspace");
  if (init !== undefined) {
    mkdirSync(join(folder, ".omfp"), { recursive: true });
    writeFileSync(join(folder, ".omfp", "init.ts"), init);
    await user.call("workspaces.reload_init", { workspaceId: workspace.id });
  }
  return { kernel, user, workspaceId: workspace.id, folder };
}

/** Resolves once `check` holds for the client's model; fails after {@link GUARD_MS}, a guard, never a wait. */
async function until(client: Client, what: string, check: (model: ModelView) => boolean): Promise<void> {
  const changes = client.changes();
  const holds = async () => {
    while (!check(client.model)) await changes.next();
  };
  const { promise: timeout, reject } = Promise.withResolvers<never>();
  const cancel = systemTimer.schedule(GUARD_MS, () => reject(new Error(`timed out waiting for ${what}`)));
  try {
    await Promise.race([holds(), timeout]);
  } finally {
    cancel();
  }
}

/** The children of `parentId` the index shows, in their order. */
function children(model: ModelView, parentId: string): ThreadSummary[] {
  return [...model.index.threads.values()].filter((thread) => thread.parentThreadId === parentId);
}

/** The text of the last assistant message of `state`. */
function lastReply(state: ThreadState | undefined): string {
  const last = state?.transcript.findLast((entry) => entry.message.role === "assistant")?.message;
  return Array.isArray(last?.content)
    ? last.content.map((block) => (block.type === "text" ? block.text : "")).join("")
    : "";
}

/** The `subagent_result` messages of `state`. */
function deliveries(state: ThreadState | undefined): number {
  return (state?.transcript ?? []).filter(
    ({ message }) => message.role === "custom" && message.customType === "subagent_result",
  ).length;
}

/** Whether the child's first `bash` call (its gate) runs. */
function gated(state: ThreadState | undefined): boolean {
  return state?.tools.some((run) => run.tool_name === "bash" && run.status === "running") === true;
}

/** The error code a call failed with: a daemon's (`CallError`) or the kernel's own (`RpcFailure`). */
async function failure(call: Promise<unknown>): Promise<string> {
  try {
    await call;
  } catch (error) {
    if (error instanceof CallError && error.failure.kind === "daemon") return error.failure.error.code;
    if (error instanceof RpcFailure) return error.code;
    throw error;
  }
  return "ok";
}

// spec: AGT-380, AGT-382, AGT-383, AGT-384, AGT-422, DMN-952
test("yolo tree completes two writes and two nested reviews without a window answering", async () => {
  const { user, workspaceId, folder } = await daemon();
  const parent = await user.call("threads.create", {
    workspace: { id: workspaceId },
    approvalMode: "yolo",
    prompt: "review in parallel",
  });
  user.subscribe(threadTopic(parent.id));
  await until(user, "two distinct results to reach the coordinator", (view) => {
    const state = view.thread(parent.id)?.state;
    return state?.settled === true && lastReply(state).startsWith("parent saw 2");
  });
  const reply = lastReply(user.model.thread(parent.id)?.state);
  const writers = children(user.model, parent.id);
  expect(writers).toHaveLength(2);
  for (const writer of writers) {
    expect(writer).toMatchObject({ readOnly: true, depth: 1 });
    const reviewers = children(user.model, writer.id);
    expect(reviewers).toHaveLength(1);
    expect(reviewers[0]).toMatchObject({ depth: 2, readOnly: true });
  }
  for (const side of ["left", "right"]) {
    expect(readFileSync(join(folder, `${side}.txt`), "utf8")).toBe(`proof-${side}`);
    expect(reply.split(`verified proof-${side}`)).toHaveLength(2);
  }
});

// spec: AGT-380
// spec: AGT-385
// spec: AGT-383
// spec: AGT-420
// spec: AGT-422
// spec: AGT-425
// spec: PRT-391
test("task creates a read-only child thread per task; task_wait hands each result over once; finished, they are archived", async () => {
  const { user, workspaceId } = await daemon();
  const parent = await user.call("threads.create", { workspace: { id: workspaceId }, prompt: "wait for two" });
  user.subscribe(threadTopic(parent.id));
  await until(user, "the parent to read both results", (model) =>
    lastReply(model.thread(parent.id)?.state).startsWith("waited:"),
  );
  const answer = lastReply(user.model.thread(parent.id)?.state);
  expect(answer).toContain("alpha (shared context: true; search tools: true)");
  // The scout kind's own tools.
  expect(answer).toContain("beta tools find,grep,ls,read");
  const state = user.model.thread(parent.id)?.state;
  // Both came through `task_wait`: no message delivered them again, no turn of the parent's but its own.
  expect(deliveries(state)).toBe(0);
  expect(state?.transcript.filter(({ message }) => message.role === "user")).toHaveLength(1);

  await until(
    user,
    "both children archived",
    (model) =>
      children(model, parent.id).every((child) => typeof child.archivedAt === "number") &&
      children(model, parent.id).length === 2,
  );
  const [alpha, beta] = children(user.model, parent.id);
  expect(alpha).toMatchObject({ title: "Alpha", parentThreadId: parent.id, depth: 1, readOnly: true });
  expect(beta).toMatchObject({ title: "Beta", parentThreadId: parent.id, depth: 1, readOnly: true });
  expect(alpha?.provenance.createdBy).toEqual({ kind: "thread", threadId: parent.id });

  // The card follows its children: their thread ids and results, its background state ended.
  const card = state?.tools.find((run) => run.tool_call_id === "call_spawn");
  expect(card?.background?.state).toBe("completed");
  const details = isObject(card?.partial_result) ? card.partial_result.details : undefined;
  const results = isObject(details) && Array.isArray(details.results) ? details.results : [];
  expect(results.map((record) => (isObject(record) ? [record.key, record.threadId, record.status] : []))).toEqual([
    ["Alpha", alpha?.id, "completed"],
    ["Beta", beta?.id, "completed"],
  ]);

  // An archived child stays readable.
  user.subscribe(threadTopic(alpha?.id ?? ""));
  await until(user, "the archived child's transcript", (model) =>
    lastReply(model.thread(alpha?.id ?? "")?.state).startsWith("alpha"),
  );
});

// spec: AGT-382
test("results ending while the parent is idle wake it with a message; each result reaches it once", async () => {
  const { user, workspaceId } = await daemon();
  const parent = await user.call("threads.create", { workspace: { id: workspaceId }, prompt: "spawn two" });
  user.subscribe(threadTopic(parent.id));
  await until(user, "the parent to read both results", (model) => {
    const state = model.thread(parent.id)?.state;
    return state?.settled === true && lastReply(state).startsWith("parent saw 2");
  });
  const transcript = user.model.thread(parent.id)?.state.transcript ?? [];
  const records = transcript.flatMap(({ message }) => {
    if (message.role !== "custom" || message.customType !== "subagent_result" || !isObject(message.details)) return [];
    return Array.isArray(message.details.results) ? message.details.results : [message.details];
  });
  expect(records.map((record) => (isObject(record) ? record.key : undefined)).sort()).toEqual(["Alpha", "Beta"]);
});

/** The `todo_reminder` messages of `state`. */
function todoReminders(state: ThreadState | undefined): number {
  return (state?.transcript ?? []).filter(
    ({ message }) => message.role === "custom" && message.customType === "todo_reminder",
  ).length;
}

// spec: AGT-520
test("a run ending with open todos while its subagent runs gets no reminder; once the result came, it does", async () => {
  const { user, workspaceId, folder } = await daemon();
  const parent = await user.call("threads.create", { workspace: { id: workspaceId }, prompt: "plan and delegate" });
  user.subscribe(threadTopic(parent.id));
  await until(user, "the parent to end its turn while its child runs", (model) => {
    const state = model.thread(parent.id)?.state;
    return state?.settled === true && lastReply(state) === "waiting for Blocked";
  });
  const [child] = children(user.model, parent.id);
  if (child === undefined) throw new Error("no child");
  user.subscribe(threadTopic(child.id));
  await until(user, "the child to hold", (model) => gated(model.thread(child.id)?.state));
  expect(todoReminders(user.model.thread(parent.id)?.state)).toBe(0);

  writeFileSync(join(folder, "go-block"), "");
  await until(user, "the parent to close its list once reminded", (model) => {
    const state = model.thread(parent.id)?.state;
    return state?.settled === true && lastReply(state) === "all done";
  });
  const state = user.model.thread(parent.id)?.state;
  expect(todoReminders(state)).toBe(1);
  expect(
    state?.transcript.some(({ message }) => message.role === "custom" && message.customType === "subagent_result"),
  ).toBe(true);
});

// spec: AGT-520
test("a child thread made with threads.create reports nothing: a run ending with open todos is reminded", async () => {
  const { user, workspaceId, folder } = await daemon();
  const parent = await user.call("threads.create", { workspace: { id: workspaceId }, prompt: "plan and create" });
  user.subscribe(threadTopic(parent.id));
  await until(user, "the parent to close its list once reminded", (model) => {
    const state = model.thread(parent.id)?.state;
    return state?.settled === true && lastReply(state) === "all done";
  });
  const [child] = children(user.model, parent.id);
  if (child === undefined) throw new Error("no child");
  user.subscribe(threadTopic(child.id));
  // The child still runs; the parent was reminded anyway.
  await until(user, "the child to hold", (model) => gated(model.thread(child.id)?.state));
  expect(todoReminders(user.model.thread(parent.id)?.state)).toBe(1);
  writeFileSync(join(folder, "go-block"), "");
});

// spec: AGT-421
test("a read-only child refuses what a window sends it; its parent's agent steers it", async () => {
  const { user, workspaceId, folder } = await daemon();
  const parent = await user.call("threads.create", { workspace: { id: workspaceId }, prompt: "steer blocked" });
  user.subscribe(threadTopic(parent.id));
  await until(user, "the child", (model) => children(model, parent.id).length === 1);
  const child = children(user.model, parent.id)[0]?.id ?? "";
  user.subscribe(threadTopic(child));
  await until(
    user,
    "the parent to steer its blocked child",
    (model) =>
      gated(model.thread(child)?.state) &&
      (model
        .thread(parent.id)
        ?.state.tools.some((run) => run.tool_call_id === "call_steer" && run.status !== "running") ??
        false),
  );
  expect(await failure(user.call("thread.prompt", { threadId: child, text: "from the user" }))).toBe("unauthorized");
  expect(await failure(user.call("thread.steer", { threadId: child, text: "from the user" }))).toBe("unauthorized");
  expect(await failure(user.call("thread.follow_up", { threadId: child, text: "from the user" }))).toBe("unauthorized");
  expect(await failure(user.call("thread.bash", { threadId: child, command: "true" }))).toBe("unauthorized");
  writeFileSync(join(folder, "go-block"), "");
  await until(user, "the parent to read the result", (model) =>
    lastReply(model.thread(parent.id)?.state).startsWith("waited:"),
  );
  expect(lastReply(user.model.thread(parent.id)?.state)).toContain("unblocked; told: from parent");
});

// spec: AGT-421
// spec: AGT-424
// spec: AGT-425
test("an interactive child takes a window's message, and stays once it ended: the user owns it", async () => {
  const { user, workspaceId, folder } = await daemon();
  const parent = await user.call("threads.create", { workspace: { id: workspaceId }, prompt: "spawn interactive" });
  user.subscribe(threadTopic(parent.id));
  await until(user, "the child", (model) => children(model, parent.id).length === 1);
  const child = children(user.model, parent.id)[0];
  const childId = child?.id ?? "";
  expect(child?.readOnly).toBeUndefined();
  user.subscribe(threadTopic(childId));
  await until(user, "the child's gate", (model) => gated(model.thread(childId)?.state));
  await user.call("thread.follow_up", { threadId: childId, text: "from the user" });
  writeFileSync(join(folder, "go-open"), "");
  await until(user, "the parent to read the result", (model) =>
    lastReply(model.thread(parent.id)?.state).startsWith("parent saw 1"),
  );
  expect(lastReply(user.model.thread(parent.id)?.state)).toContain("told: from the user");
  expect(user.model.index.threads.get(childId)?.archivedAt).toBeUndefined();
  // Its task ended, but the turn the user started runs: archiving the parent is a running-child conflict.
  await user.call("thread.prompt", { threadId: childId, text: "block again" });
  await until(
    user,
    "the child's second command",
    (model) =>
      model
        .thread(childId)
        ?.state.tools.some((run) => run.tool_call_id === "call_again" && run.status === "running") === true,
  );
  expect(await failure(user.call("threads.archive", { threadId: parent.id }))).toBe("conflict");
  writeFileSync(join(folder, "go-again"), "");
  await until(user, "the child's second turn to settle", (model) => {
    const state = model.thread(childId)?.state;
    return state?.settled === true && lastReply(state).includes("block again");
  });
  await user.call("threads.archive", { threadId: parent.id });
});

// spec: AGT-324
// spec: AGT-422
test("a child whose background job runs ends only after the run the job's end starts: its reply is the result", async () => {
  const { user, workspaceId, folder } = await daemon();
  const parent = await user.call("threads.create", { workspace: { id: workspaceId }, prompt: "spawn builder" });
  user.subscribe(threadTopic(parent.id));
  await until(user, "the child", (model) => children(model, parent.id).length === 1);
  const child = children(user.model, parent.id)[0]?.id ?? "";
  user.subscribe(threadTopic(child));
  await until(user, "the child's run to settle with its job running", (model) => {
    const state = model.thread(child)?.state;
    return state?.settled === true && lastReply(state) === "build started";
  });
  expect(user.model.index.threads.get(child)?.archivedAt).toBeUndefined();
  writeFileSync(join(folder, "go-build"), "");
  await until(user, "the parent to read the result", (model) =>
    lastReply(model.thread(parent.id)?.state).startsWith("parent saw 1"),
  );
  expect(lastReply(user.model.thread(parent.id)?.state)).toContain("build ended: Background job");
  expect(lastReply(user.model.thread(parent.id)?.state)).toContain("exited with code 3");
  expect(lastReply(user.model.thread(child)?.state)).toStartWith("build ended:");
});

// spec: AGT-424
test("a stopped child whose background job runs still counts as running: deleting its parent keeps it", async () => {
  const { user, workspaceId, folder } = await daemon();
  const parent = await user.call("threads.create", { workspace: { id: workspaceId }, prompt: "spawn builder" });
  user.subscribe(threadTopic(parent.id));
  await until(user, "the child", (model) => children(model, parent.id).length === 1);
  const child = children(user.model, parent.id)[0]?.id ?? "";
  user.subscribe(threadTopic(child));
  await until(user, "the child's run to settle with its job running", (model) => {
    const state = model.thread(child)?.state;
    return state?.settled === true && lastReply(state) === "build started";
  });
  // A plain stop ends its task and its host, not its job.
  await user.call("thread.stop", { threadId: child });
  await until(user, "the child stopped", (model) => model.index.threads.get(child)?.process.state === "stopped");
  expect(await failure(user.call("threads.delete", { threadId: parent.id }))).toBe("conflict");
  await user.call("threads.delete", { threadId: parent.id, jobs: "keep" });
  await until(user, "the parent deleted", (model) => !model.index.threads.has(parent.id));
  expect(user.model.index.threads.has(child)).toBe(true);
  writeFileSync(join(folder, "go-build"), "");
});

/** A parent that spawned a `Blocked` child and settled while the child waits for `go-block`; their ids. */
async function settledWithBlockedChild(user: Client, workspaceId: string): Promise<{ parent: string; child: string }> {
  const parent = await user.call("threads.create", { workspace: { id: workspaceId }, prompt: "spawn blocked" });
  user.subscribe(threadTopic(parent.id));
  await until(user, "the parent to settle with its child running", (model) => {
    const state = model.thread(parent.id)?.state;
    return state?.settled === true && lastReply(state) === "spawned" && children(model, parent.id).length === 1;
  });
  return { parent: parent.id, child: children(user.model, parent.id)[0]?.id ?? "" };
}

// spec: DMN-1069
test("a settled parent whose subagent still runs cannot move to another workspace", async () => {
  const { user, workspaceId, folder } = await daemon();
  const { parent } = await settledWithBlockedChild(user, workspaceId);
  const other = (await user.call("workspaces.list", {})).workspaces.find((workspace) => workspace.id !== workspaceId);
  const move = user.call("threads.reorder", { threadId: parent, workspaceId: other?.id ?? "" });
  expect(await failure(move)).toBe("conflict");
  expect(user.model.index.threads.get(parent)?.workspaceId).toBe(workspaceId);
  writeFileSync(join(folder, "go-block"), "");
});

// spec: AGT-424
test("deleting a parent but keeping its running child keeps their shared local:// folder until the child goes", async () => {
  const { kernel, user, workspaceId } = await daemon();
  const { parent, child } = await settledWithBlockedChild(user, workspaceId);
  const parentFolder = dirname(kernel.threads.require(parent).sessionDir);
  const shared = join(parentFolder, "sessions", "local");
  mkdirSync(shared, { recursive: true });
  writeFileSync(join(shared, "plan.md"), "the plan\n");
  await user.call("threads.delete", { threadId: parent, jobs: "keep" });
  await until(user, "the parent deleted", (model) => !model.index.threads.has(parent));
  expect(user.model.index.threads.has(child)).toBe(true);
  // Only the shared folder stays of the parent's.
  expect(readdirSync(parentFolder)).toEqual(["sessions"]);
  expect(readdirSync(join(parentFolder, "sessions"))).toEqual(["local"]);
  expect(existsSync(join(shared, "plan.md"))).toBe(true);
  await user.call("threads.delete", { threadId: child });
  expect(existsSync(parentFolder)).toBe(false);
});

// spec: AGT-424
test("a kept child whose parent was deleted delegates in the deleted parent's local:// folder", async () => {
  const { kernel, user, workspaceId, folder } = await daemon();
  const parent = await user.call("threads.create", { workspace: { id: workspaceId }, prompt: "spawn holder" });
  user.subscribe(threadTopic(parent.id));
  await until(user, "the child", (model) => children(model, parent.id).length === 1);
  const child = children(user.model, parent.id)[0]?.id ?? "";
  user.subscribe(threadTopic(child));
  await until(user, "the child's gate", (model) => gated(model.thread(child)?.state));
  const shared = join(dirname(kernel.threads.require(parent.id).sessionDir), "sessions", "local");
  mkdirSync(shared, { recursive: true });
  writeFileSync(join(shared, "plan.md"), "the plan\n");
  await user.call("threads.delete", { threadId: parent.id, jobs: "keep" });
  await until(user, "the parent deleted", (model) => !model.index.threads.has(parent.id));
  writeFileSync(join(folder, "go-hold"), "");
  await until(user, "the child to relay its own child's read", (model) =>
    lastReply(model.thread(child)?.state).startsWith("held:"),
  );
  expect(lastReply(user.model.thread(child)?.state)).toContain("plan: the plan");
});

// spec: AGT-384
// spec: AGT-411
// spec: AGT-420
test("with agents.maxDepth 1 a child has no task tool, and no agent makes a child of it", async () => {
  const { kernel, user, workspaceId } = await daemon(
    "export default (ctx) => { ctx.settings({ agents: { maxDepth: 1 } }); };",
  );
  const parent = await user.call("threads.create", { workspace: { id: workspaceId }, prompt: "spawn probe" });
  user.subscribe(threadTopic(parent.id));
  await until(user, "the parent to read the probe", (model) =>
    lastReply(model.thread(parent.id)?.state).startsWith("parent saw 1"),
  );
  expect(lastReply(user.model.thread(parent.id)?.state)).toContain("probe has task: false");
  const child = children(user.model, parent.id)[0]?.id ?? "";
  const asAgent = (threadId: string) => ({
    client: `thread/${threadId}`,
    connection: null,
    principal: { kind: "agent" as const, threadId },
  });
  const deeper = kernel.methods.call("threads.create", { parentThreadId: child }, asAgent(child));
  expect(await failure(deeper)).toBe("limit_reached");
  // Only an agent makes a child, and only of its own thread.
  expect(
    await failure(user.call("threads.create", { workspace: { id: workspaceId }, parentThreadId: parent.id })),
  ).toBe("unauthorized");
  expect(await failure(kernel.methods.call("threads.create", { parentThreadId: parent.id }, asAgent(child)))).toBe(
    "unauthorized",
  );
  const made = (await kernel.methods.call(
    "threads.create",
    { parentThreadId: parent.id, title: "made" },
    asAgent(parent.id),
  )) as ThreadSummary;
  expect(made).toMatchObject({ parentThreadId: parent.id, depth: 1, readOnly: true, workspaceId });
});

// spec: AGT-383
test("children ending together while task_wait waits: the one it hands over is the only one marked read", async () => {
  const { kernel, user, workspaceId } = await daemon();
  const parent = await user.call("threads.create", { workspace: { id: workspaceId }, prompt: "wait for blocked two" });
  user.subscribe(threadTopic(parent.id));
  await until(user, "both children", (model) => children(model, parent.id).length === 2);
  const [first, second] = children(user.model, parent.id).map((child) => child.id);
  for (const child of [first, second]) user.subscribe(threadTopic(child ?? ""));
  await until(
    user,
    "both gates and the parent's wait",
    (model) =>
      gated(model.thread(first ?? "")?.state) &&
      gated(model.thread(second ?? "")?.state) &&
      model.thread(parent.id)?.state.tools.some((run) => run.tool_call_id === "call_wait") === true,
  );
  // In one tick: both results are on their way before the waiting call goes on.
  kernel.threads.stop(first ?? "", false);
  kernel.threads.stop(second ?? "", false);
  // Both reach the parent: one through the wait, the other as a message (or both through the wait, when the call
  // was not waiting yet); none is marked read without reaching it.
  const said = (model: ModelView) =>
    (model.thread(parent.id)?.state.transcript ?? [])
      .flatMap(({ message }) => (message.role === "assistant" ? [JSON.stringify(message.content)] : []))
      .join("\n");
  await until(
    user,
    "both results",
    (model) => said(model).includes("Subagent `First`") && said(model).includes("Subagent `Second`"),
  );
});

// spec: AGT-385
// spec: AGT-422
test("a child whose agent kind lists no tools runs its caller's active tools", async () => {
  const { user, workspaceId, folder } = await daemon();
  mkdirSync(join(folder, ".omfp", "agents"), { recursive: true });
  writeFileSync(
    join(folder, ".omfp", "agents", "relay.md"),
    "---\nname: relay\ndescription: Relays a plain child's tools.\ntools: read, task, task_wait\n---\n\nRelay.\n",
  );
  const parent = await user.call("threads.create", { workspace: { id: workspaceId }, prompt: "spawn relay" });
  user.subscribe(threadTopic(parent.id));
  await until(user, "the parent to read the relay", (model) =>
    lastReply(model.thread(parent.id)?.state).startsWith("parent saw 1"),
  );
  // The relay's `read`, not the default `bash`, `edit` and search tools; at depth 2 its `task` is gone (AGT-384).
  expect(lastReply(user.model.thread(parent.id)?.state)).toMatch(/plain tools read$/);
});

// spec: AGT-424
// spec: AGT-431
test("archiving a parent while its child runs is a conflict; with kill the child stops and is archived with it", async () => {
  const { kernel, user, workspaceId } = await daemon();
  const parent = await user.call("threads.create", { workspace: { id: workspaceId }, prompt: "spawn blocked" });
  user.subscribe(threadTopic(parent.id));
  await until(user, "the child", (model) => children(model, parent.id).length === 1);
  const child = children(user.model, parent.id)[0]?.id ?? "";
  user.subscribe(threadTopic(child));
  await until(user, "the child's gate", (model) => gated(model.thread(child)?.state));
  // Its parent's list shows it running, how long, its one request, its cost and its context, without starting anything.
  const listed = (await kernel.methods.call(
    "agents.read",
    { uri: "thread://" },
    { client: `thread/${parent.id}`, connection: null, principal: { kind: "agent" as const, threadId: parent.id } },
  )) as { text: string };
  expect(listed.text).toMatch(
    new RegExp(
      `^thread://${child}  Blocked — running \\d+s · 1 req · \\$0\\.00 · ctx [\\d.]+[KM]?/[\\d.]+[KM]? · read-only$`,
    ),
  );
  const conflict = await user.call("threads.archive", { threadId: parent.id }).catch((error: unknown) => error);
  expect(
    conflict instanceof CallError && conflict.failure.kind === "daemon" ? conflict.failure.error : conflict,
  ).toEqual({
    code: "conflict",
    message: 'runs the thread\'s agent started or its subagents still run: pass jobs "kill" or "keep"',
    details: { runs: [], children: [{ threadId: child, title: "Blocked" }] },
  });
  await user.call("threads.archive", { threadId: parent.id, jobs: "kill" });
  await until(user, "both archived, the child stopped", (model) => {
    const summary = model.index.threads.get(child);
    return (
      typeof summary?.archivedAt === "number" &&
      summary.process.state === "stopped" &&
      typeof model.index.threads.get(parent.id)?.archivedAt === "number"
    );
  });
  // Its result says it was stopped, on the parent's card.
  await until(
    user,
    "the card's end",
    (model) =>
      model.thread(parent.id)?.state.tools.find((run) => run.tool_call_id === "call_spawn")?.background?.state ===
      "cancelled",
  );
});

/** The text of the result of the parent's tool call `toolCallId`. */
function toolResult(state: ThreadState | undefined, toolCallId: string): { text: string; isError: boolean } {
  const message = state?.transcript.find(
    (entry) => entry.message.role === "toolResult" && entry.message.toolCallId === toolCallId,
  )?.message;
  if (message?.role !== "toolResult") return { text: "", isError: false };
  const text = (message.content ?? []).map((block) => (block.type === "text" ? (block.text ?? "") : "")).join("");
  return { text, isError: message.isError === true };
}

// spec: AGT-430
// spec: AGT-431
// spec: AGT-432
// spec: AGT-433
// spec: DMN-1220
test("read thread:// lists the children and reads a child's transcript, paged, without starting it; other tools refuse it", async () => {
  const { kernel, user, workspaceId, folder } = await daemon();
  writeFileSync(join(folder, "notes.txt"), "alpha\nbeta\ngamma\n");
  // `always-ask`: reading a transcript never asks.
  const parent = await user.call("threads.create", {
    workspace: { id: workspaceId },
    prompt: "read children",
    approvalMode: "always-ask",
  });
  user.subscribe(threadTopic(parent.id));
  await until(user, "the parent's reads", (model) => lastReply(model.thread(parent.id)?.state).startsWith("read done"));
  const state = user.model.thread(parent.id)?.state;
  expect(lastReply(state)).toBe("read done; conventions: true");
  const child = children(user.model, parent.id)[0]?.id ?? "";

  const list = toolResult(state, "call_list");
  expect(list.isError).toBe(false);
  // Ended: how long ago and how long it ran, its three requests and cost; its context while its host still runs.
  const ended = "(idle|archived), ended \\d+s ago after \\d+s";
  const spent = "3 req · \\$0\\.00( · ctx [\\d.]+[KM]?/[\\d.]+[KM]?)?";
  expect(list.text).toMatch(new RegExp(`^thread://${child}  Lister — ${ended} · ${spent} · read-only$`));

  const read = toolResult(state, "call_read").text.split("\n\n");
  expect(read[0]).toMatch(
    new RegExp(`^thread://${child}  Lister — ${ended} · child of thread://${parent.id} · ${spent} · read-only$`),
  );
  expect(read[1]).toBe("[user] read two files");
  expect(read[2]).toStartWith("[tool] read missing.txt → error: ");
  expect(read[3]).toBe("[tool] read notes.txt → alpha (+2 lines)");
  expect(read[4]).toBe("[assistant] listed");
  expect(read).toHaveLength(5);

  expect(toolResult(state, "call_page").text).toBe("[user] read two files\n\n[lines 3-3 of 9; read on with offset 4]");
  for (const id of ["call_ls", "call_grep"]) {
    expect(toolResult(state, id)).toEqual({
      text: `thread://${child} is a thread's read-only transcript: read it with read`,
      isError: true,
    });
  }
  // No question was asked for any of it.
  expect(state?.interactions).toEqual([]);

  // Once the child's conversation is released, a read comes from its session file and leaves its host stopped.
  await until(user, "the child archived and stopped", (model) => {
    const summary = model.index.threads.get(child);
    return typeof summary?.archivedAt === "number" && summary.process.state === "stopped";
  });
  const runtime = kernel.threads.require(child);
  expect(runtime.release()).toBe(true);
  const asParent = {
    client: `thread/${parent.id}`,
    connection: null,
    principal: { kind: "agent" as const, threadId: parent.id },
  };
  const again = (await kernel.methods.call("agents.read", { uri: `thread://${child}` }, asParent)) as { text: string };
  expect(again.text).toContain("[assistant] listed");
  // A stopped host is not asked: its context is left out, the rest comes from the kernel and the session file.
  expect(again.text.split("\n\n")[0]).toMatch(
    new RegExp(
      `^thread://${child}  Lister — archived, ended \\d+s ago after \\d+s · child of thread://${parent.id} · 3 req · \\$0\\.00 · read-only$`,
    ),
  );
  expect(runtime.hostState).toBe("stopped");
  expect(user.model.index.threads.get(child)?.process.state).toBe("stopped");
  expect(await failure(kernel.methods.call("agents.read", { uri: "thread://01NOSUCHTHREAD" }, asParent))).toBe(
    "not_found",
  );
});

// spec: DMN-2145, AGT-382
test("aborting a parent with a finished subagent returns its steered draft without launching a delivery turn", async () => {
  const { user, workspaceId, kernel } = await daemon();
  const parent = await user.call("threads.create", {
    workspace: { id: workspaceId },
    prompt: "abort with finished child",
  });
  user.subscribe(threadTopic(parent.id));
  await until(user, "the child to finish and archive while the parent is still busy", (model) => {
    const state = model.thread(parent.id)?.state;
    const kids = children(model, parent.id);
    return (
      kids.length === 1 &&
      typeof kids[0]?.archivedAt === "number" &&
      state?.tools.some((run) => run.tool_call_id === "call_hold" && run.status === "running") === true
    );
  });
  await user.call("thread.steer", { threadId: parent.id, text: "keep parent steer" });
  await until(
    user,
    "the parent steer to be queued",
    (model) => model.thread(parent.id)?.state.queue.steering.join(",") === "keep parent steer",
  );

  expect(await user.call("thread.abort", { threadId: parent.id })).toEqual({
    steering: [{ text: "keep parent steer" }],
    followUp: [],
  });
  await until(user, "the parent to settle aborted", (model) => model.thread(parent.id)?.state.settled === true);
  // A round-trip to the host ensures any unwanted delivery triggered on aborted settlement would have run.
  await user.call("thread.state", { threadId: parent.id });
  const afterAbort = user.model.thread(parent.id)?.state;
  expect(afterAbort?.settled).toBe(true);
  expect(deliveries(afterAbort)).toBe(0);
  expect(
    kernel.store.db
      .query<{ delivered: number }, [string]>("SELECT delivered FROM subagents WHERE parent_id = ?")
      .all(parent.id),
  ).toEqual([{ delivered: 0 }]);

  // Continuing the parent later still delivers the finished child's result once that turn settles.
  await user.call("thread.prompt", { threadId: parent.id, text: "after abort" });
  await until(user, "the parent to receive the pending child result on continuation", (model) => {
    const state = model.thread(parent.id)?.state;
    return state?.settled === true && lastReply(state).startsWith("parent saw 1:");
  });
  expect(deliveries(user.model.thread(parent.id)?.state)).toBe(1);
});
