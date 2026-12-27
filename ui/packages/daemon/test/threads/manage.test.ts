// Managing threads through the kernel with the fake hosts (real workers, port 0, a temporary directory): titles,
// archives and their cleanup, deletion, the order of the left column, conversation search over session files, forks
// of a session, the prompt history and the activity log of agents' calls.

import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { INDEX_TOPIC, threadTopic } from "@omfp/protocol";
import { CallError, type Client } from "../../../client/src/index.ts";
import { deleteExpired, forkTitle } from "../../src/features/threads/manage.ts";
import { admitMessage } from "../../src/features/threads.ts";
import { titledThreads } from "../../src/features/titles.ts";
import { until, within } from "../kernel/support.ts";
import { cleanup, client, messageEntry, started, workspaceIds, writeSession } from "./support.ts";

const homes: string[] = [];

afterEach(async () => {
  await cleanup();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

/** The error code a call failed with. */
async function failure(call: Promise<unknown>): Promise<string> {
  try {
    await call;
  } catch (error) {
    if (error instanceof CallError && error.failure.kind === "daemon") return error.failure.error.code;
    throw error;
  }
  throw new Error("the call succeeded");
}

// spec: DMN-1060
// spec: PRT-400
// spec: PRT-450
test("a thread is renamed, archived, listed without archived ones and unarchived", async () => {
  const { test: daemon } = await started();
  const user = client(daemon);
  const [workspaceId] = await workspaceIds(user);
  if (workspaceId === undefined) throw new Error("no workspace");
  const thread = await user.call("threads.create", { workspace: { id: workspaceId }, prompt: "hello there" });
  expect(thread.titleSource).toBe("placeholder");
  const renamed = await user.call("threads.update", { threadId: thread.id, title: "  Cart fix  " });
  expect(renamed).toMatchObject({ title: "Cart fix", titleSource: "set" });
  const quiet = await user.call("threads.create", { workspace: { id: workspaceId }, approvalMode: "always-ask" });
  expect((await user.call("thread.session", { threadId: quiet.id })).approvalMode).toBe("always-ask");
  expect(quiet.approvalMode).toBe("always-ask");
  user.subscribe(INDEX_TOPIC);
  await until(user, "the summary's mode", (model) => model.index.threads.get(quiet.id)?.approvalMode === "always-ask");
  const updated = await user.call("threads.update", { threadId: quiet.id, approvalMode: "write" });
  expect(updated.approvalMode).toBe("write");
  await until(user, "the new mode", (model) => model.index.threads.get(quiet.id)?.approvalMode === "write");
  expect((await user.call("thread.session", { threadId: quiet.id })).approvalMode).toBe("write");
  await user.call("threads.update", { threadId: quiet.id, approvalMode: "yolo" });
  await until(user, "the default mode", (model) => model.index.threads.get(quiet.id)?.approvalMode === undefined);
  await user.call("threads.update", { threadId: quiet.id, approvalMode: "write" });
  expect(await failure(user.call("threads.update", { threadId: quiet.id, approvalMode: "never" as "write" }))).toBe(
    "bad_request",
  );
  await user.call("threads.delete", { threadId: quiet.id });

  await user.call("threads.archive", { threadId: thread.id });
  await until(
    user,
    "the archived summary",
    (model) => typeof model.index.threads.get(thread.id)?.archivedAt === "number",
  );
  expect(user.model.index.threads.get(thread.id)?.process.state).toBe("stopped");
  expect((await user.call("threads.list", {})).threads.map((listed) => listed.id)).toEqual([]);
  expect((await user.call("threads.list", { includeArchived: true })).threads.map((listed) => listed.id)).toEqual([
    thread.id,
  ]);
  expect(await failure(user.call("threads.archive", { threadId: thread.id, jobs: "later" as "kill" }))).toBe(
    "bad_request",
  );

  await user.call("threads.unarchive", { threadId: thread.id });
  await until(user, "the unarchived summary", (model) => model.index.threads.get(thread.id)?.archivedAt === undefined);
  expect((await user.call("threads.list", { workspaceId })).threads.map((listed) => listed.id)).toEqual([thread.id]);
  expect((await user.call("threads.list", { workspaceId: "nope" })).threads).toEqual([]);
});

// spec: DMN-1061
test("archived threads older than delete_archived_after are deleted with their sessions", async () => {
  const { test: daemon, kernel } = await started();
  const user = client(daemon);
  const [workspaceId] = await workspaceIds(user);
  if (workspaceId === undefined) throw new Error("no workspace");
  const old = await user.call("threads.create", { workspace: { id: workspaceId }, title: "old" });
  const kept = await user.call("threads.create", { workspace: { id: workspaceId }, title: "kept" });
  await user.call("threads.archive", { threadId: old.id });
  const archivedAt = kernel.threads.require(old.id).row.archivedAt ?? 0;
  const folder = dirname(kernel.threads.require(old.id).sessionDir);
  await deleteExpired(kernel, archivedAt + 7 * 86_400_000 - 1);
  expect(kernel.threads.get(old.id)).toBeDefined();
  await deleteExpired(kernel, archivedAt + 7 * 86_400_000);
  expect(kernel.threads.get(old.id)).toBeUndefined();
  expect(existsSync(folder)).toBe(false);
  expect(kernel.threads.require(kept.id).row.position).toBe(0);
});

// spec: DMN-1067
test("thread.session says a thread waiting on a card needs attention, as its summary does", async () => {
  const { test: daemon, kernel } = await started();
  const user = client(daemon);
  const [workspaceId] = await workspaceIds(user);
  if (workspaceId === undefined) throw new Error("no workspace");
  const thread = await user.call("threads.create", { workspace: { id: workspaceId }, title: "card" });
  expect((await user.call("thread.session", { threadId: thread.id })).needsAttention).toBe(false);
  // An `omfp_card` call waiting for its answer, with no dialog.
  kernel.threads.require(thread.id).push({
    kind: "pi",
    event: {
      type: "tool_execution_update",
      toolCallId: "call_card",
      toolName: "omfp_card",
      partialResult: { content: [], details: { status: "waiting" } },
    },
  });
  expect(kernel.threads.require(thread.id).summary().needsAttention).toBe(true);
  expect((await user.call("thread.session", { threadId: thread.id })).needsAttention).toBe(true);
});

// spec: DMN-211
test("a workspace another thread adopted while the first one's host was starting survives that host's failure", async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "omfp-home-")));
  homes.push(home);
  const { test: daemon } = await started({ home, model: { provider: "fake", id: "fail-init-released" } });
  const user = client(daemon);
  user.subscribe(INDEX_TOPIC);
  const first = user.call("threads.create", { workspace: { new: { name: "shared" } }, prompt: "hello" });
  const sharedOf = () => [...user.model.index.workspaces.values()].find((workspace) => workspace.name === "shared");
  await until(user, "the new workspace", () => sharedOf() !== undefined);
  const shared = sharedOf();
  if (shared === undefined) throw new Error("no new workspace");
  const second = await user.call("threads.create", { workspace: { id: shared.id }, title: "mine" });
  writeFileSync(join(shared.path, "notes.md"), "mine");
  // The first thread's host fails now (`fail-init-released` waits for this file).
  writeFileSync(join(shared.path, ".release-init"), "");
  expect(await failure(first)).toBe("thread_failed");
  const kept = (await user.call("workspaces.list", {})).workspaces.find(({ id }) => id === shared.id);
  expect(kept?.threadIds).toEqual([second.id]);
  expect(existsSync(join(shared.path, "notes.md"))).toBe(true);
});

// spec: DMN-1062
test("deleting a thread removes it, its session files and its place", async () => {
  const { test: daemon, kernel } = await started();
  const user = client(daemon);
  const [workspaceId] = await workspaceIds(user);
  if (workspaceId === undefined) throw new Error("no workspace");
  const first = await user.call("threads.create", { workspace: { id: workspaceId }, prompt: "one" });
  const second = await user.call("threads.create", { workspace: { id: workspaceId }, title: "two" });
  const folder = dirname(kernel.threads.require(first.id).sessionDir);
  expect(existsSync(folder)).toBe(true);
  user.subscribe(INDEX_TOPIC);
  // Its first message started its title policy; the deletion takes it (no growth over a long run).
  expect(titledThreads(kernel)).toContain(first.id);
  await user.call("threads.delete", { threadId: first.id, jobs: "kill" });
  await until(user, "the removal", (model) => !model.index.threads.has(first.id));
  expect(titledThreads(kernel)).not.toContain(first.id);
  expect(existsSync(folder)).toBe(false);
  await until(user, "the renumbering", (model) => model.index.threads.get(second.id)?.position === 0);
  expect(await failure(user.call("threads.delete", { threadId: first.id }))).toBe("not_found");
});

// spec: DMN-282
// spec: DMN-1069
test("threads.reorder moves a thread within its workspace and into another one", async () => {
  const { test: daemon, kernel } = await started();
  const user = client(daemon);
  const [alpha, beta] = await workspaceIds(user);
  if (alpha === undefined || beta === undefined) throw new Error("two workspaces expected");
  const ids: string[] = [];
  for (const title of ["a", "b", "c"]) {
    ids.push((await user.call("threads.create", { workspace: { id: alpha }, title })).id);
  }
  const [a, b, c] = ids as [string, string, string];
  const order = (workspaceId: string) =>
    kernel.threads
      .list()
      .filter((thread) => thread.row.workspaceId === workspaceId)
      .sort((x, y) => x.row.position - y.row.position)
      .map((thread) => thread.row.title);

  expect(order(alpha)).toEqual(["c", "b", "a"]);
  await user.call("threads.reorder", { threadId: a, beforeId: c });
  expect(order(alpha)).toEqual(["a", "c", "b"]);
  await user.call("threads.reorder", { threadId: c });
  expect(order(alpha)).toEqual(["a", "b", "c"]);
  await user.call("threads.reorder", { threadId: b, workspaceId: beta });
  expect(order(alpha)).toEqual(["a", "c"]);
  expect(order(beta)).toEqual(["b"]);
  expect(kernel.threads.require(b).row.workspaceId).toBe(beta);
  await user.call("threads.reorder", { threadId: a, workspaceId: beta, beforeId: b });
  expect(order(beta)).toEqual(["a", "b"]);
  expect(order(alpha)).toEqual(["c"]);

  await user.call("threads.reorder", { threadId: c, workspaceId: beta });
  expect(order(beta)).toEqual(["a", "b", "c"]);

  expect(await failure(user.call("threads.reorder", { threadId: a, beforeId: a }))).toBe("bad_request");
  expect(await failure(user.call("threads.reorder", { threadId: a, beforeId: "nope" }))).toBe("not_found");
});

// spec: DMN-1922
test("most recent chat creation, prompt and turn settlement pop thread and workspace to top while keeping manual reorder", async () => {
  const { test: daemon, kernel } = await started();
  const user = client(daemon);
  const [alpha, beta] = await workspaceIds(user);
  if (alpha === undefined || beta === undefined) throw new Error("two workspaces expected");

  const workspaceOrder = async () => (await user.call("workspaces.list", {})).workspaces.map((w) => w.id);
  const threadOrder = (workspaceId: string) =>
    kernel.threads
      .list()
      .filter((t) => t.row.workspaceId === workspaceId)
      .sort((x, y) => x.row.position - y.row.position)
      .map((t) => t.id);

  // Creating chats pops the thread and its workspace to position 0.
  const a1 = await user.call("threads.create", { workspace: { id: alpha }, title: "a1" });
  const a2 = await user.call("threads.create", { workspace: { id: alpha }, title: "a2" });
  expect(threadOrder(alpha)).toEqual([a2.id, a1.id]);
  expect(await workspaceOrder()).toEqual([alpha, beta]);

  const b1 = await user.call("threads.create", { workspace: { id: beta }, title: "b1" });
  expect(await workspaceOrder()).toEqual([beta, alpha]);

  // Ephemeral, job and child threads do not hijack workspace order.
  await user.call("threads.create", { workspace: { id: alpha }, title: "temp", ephemeral: true });
  expect(await workspaceOrder()).toEqual([beta, alpha]);
  kernel.threads.create({
    workspaceId: alpha,
    title: "nightly",
    client: "job",
    createdBy: { kind: "job", job: "nightly" },
  });
  expect(await workspaceOrder()).toEqual([beta, alpha]);
  kernel.threads.create({
    workspaceId: alpha,
    title: "child",
    client: "agent",
    createdBy: { kind: "thread", threadId: a1.id },
    parent: { threadId: a1.id, readOnly: true },
  });
  expect(await workspaceOrder()).toEqual([beta, alpha]);

  // Prompting an older thread in another workspace pops both the thread and its workspace to position 0.
  user.subscribe(threadTopic(a1.id));
  await user.call("thread.prompt", { threadId: a1.id, text: "wake alpha" });
  await until(
    user,
    "a1 settled",
    (model) => (model.thread(a1.id)?.state.transcript.length ?? 0) >= 2 && model.thread(a1.id)?.state.settled === true,
  );
  expect(threadOrder(alpha)[0]).toBe(a1.id);
  expect(await workspaceOrder()).toEqual([alpha, beta]);

  // Manual reorder still works.
  await user.call("workspaces.reorder", { workspaceId: beta, beforeId: alpha });
  expect(await workspaceOrder()).toEqual([beta, alpha]);
  await user.call("threads.reorder", { threadId: a2.id, beforeId: a1.id });
  expect(threadOrder(alpha).slice(0, 2)).toEqual([a2.id, a1.id]);

  // Aborted settlement does not promote; a non-aborted agent_settled updates updatedAt and pops to top.
  const b1Runtime = kernel.threads.require(b1.id);
  const a1Runtime = kernel.threads.require(a1.id);
  const beforeAborted = a1Runtime.row.updatedAt;
  a1Runtime.push({ kind: "pi", event: { type: "agent_settled", aborted: true } });
  expect(a1Runtime.row.updatedAt).toBe(beforeAborted);
  expect(await workspaceOrder()).toEqual([beta, alpha]);
  expect(threadOrder(alpha).slice(0, 2)).toEqual([a2.id, a1.id]);

  a1Runtime.push({ kind: "pi", event: { type: "agent_settled", aborted: false } });
  expect(await workspaceOrder()).toEqual([alpha, beta]);
  expect(threadOrder(alpha)[0]).toBe(a1.id);

  b1Runtime.push({ kind: "pi", event: { type: "agent_settled", aborted: false } });
  expect(await workspaceOrder()).toEqual([beta, alpha]);

  // Native provider harness chats (Claude, Codex, Antigravity) also pop themselves and their workspace to top.
  const native = kernel.threads.create({
    workspaceId: alpha,
    title: "claude-chat",
    client: "test",
    harness: {
      version: 1,
      revision: "e".repeat(64),
      identity: {
        kind: "claude",
        node: "local",
        id: "a",
        account: "office",
        access: "full",
        tools: "omfp",
        checksLogin: true,
      },
    },
  });
  expect(await workspaceOrder()).toEqual([alpha, beta]);
  expect(threadOrder(alpha)[0]).toBe(native.id);

  // Move beta back on top, then admit a message on the native chat and verify it pops back to top.
  admitMessage(kernel, b1Runtime, "ping beta");
  expect(await workspaceOrder()).toEqual([beta, alpha]);
  admitMessage(kernel, native, "ping claude");
  expect(await workspaceOrder()).toEqual([alpha, beta]);
  expect(threadOrder(alpha)[0]).toBe(native.id);

  // Move beta back on top, then settle a turn on the native chat and verify it pops back to top.
  b1Runtime.push({ kind: "pi", event: { type: "agent_settled", aborted: false } });
  expect(await workspaceOrder()).toEqual([beta, alpha]);
  native.push({ kind: "pi", event: { type: "agent_settled", aborted: false } });
  expect(await workspaceOrder()).toEqual([alpha, beta]);
  expect(threadOrder(alpha)[0]).toBe(native.id);
});

// spec: DMN-076
test("threads.search finds user and assistant text in session files, newest first", async () => {
  const { test: daemon, kernel } = await started();
  const user = client(daemon);
  const [workspaceId] = await workspaceIds(user);
  if (workspaceId === undefined) throw new Error("no workspace");
  const older = await user.call("threads.create", { workspace: { id: workspaceId }, title: "older" });
  const newer = await user.call("threads.create", { workspace: { id: workspaceId }, title: "newer" });
  const other = await user.call("threads.create", { workspace: { id: workspaceId }, title: "other" });
  writeSession(kernel.threads.require(older.id).sessionDir, "2026-01-01_a.jsonl", "a", [
    messageEntry("u1", null, { role: "user", content: "Why is the checkout test FLAKY?" }),
  ]);
  writeSession(kernel.threads.require(newer.id).sessionDir, "2026-01-01_b.jsonl", "b", [
    messageEntry("u1", null, { role: "user", content: "hello" }),
    messageEntry("a1", "u1", {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "flaky hidden" },
        { type: "text", text: `${"x".repeat(100)} the flaky one ${"y".repeat(100)}` },
      ],
    }),
  ]);
  writeSession(kernel.threads.require(other.id).sessionDir, "2026-01-01_c.jsonl", "c", [
    messageEntry("t1", null, { role: "toolResult", content: "flaky output" }),
  ]);

  const { results } = await user.call("threads.search", { query: " Flaky " });
  expect(results.map((result) => result.threadId).sort()).toEqual([newer.id, older.id].sort());
  expect(results.find((result) => result.threadId === older.id)?.snippet).toBe("Why is the checkout test FLAKY?");
  const cut = results.find((result) => result.threadId === newer.id)?.snippet ?? "";
  expect(cut.startsWith("…") && cut.endsWith("…") && cut.includes("the flaky one")).toBe(true);
  expect((await user.call("threads.search", { query: "f" })).results).toEqual([]);
});

// spec: DMN-1072
// spec: DMN-303
// spec: DMN-304
// spec: PRT-401
test("threads.fork copies a session, whole or cut after a message with its tool results", async () => {
  const { test: daemon, kernel } = await started();
  const user = client(daemon);
  const [workspaceId] = await workspaceIds(user);
  if (workspaceId === undefined) throw new Error("no workspace");
  const source = await user.call("threads.create", { workspace: { id: workspaceId }, title: "Fix the cart" });
  expect(await failure(user.call("threads.fork", { threadId: source.id }))).toBe("bad_request");
  const file = writeSession(kernel.threads.require(source.id).sessionDir, "2026-01-01_s.jsonl", "S", [
    messageEntry("u1", null, { role: "user", content: "\n  Fix the cart\nthen test" }),
    messageEntry("a1", "u1", {
      role: "assistant",
      content: [
        { type: "toolCall", id: "call_1", name: "bash", arguments: {} },
        { type: "toolCall", id: "call_2", name: "read", arguments: {} },
      ],
    }),
    messageEntry("r1", "a1", { role: "toolResult", toolCallId: "call_1", content: "ok" }),
    messageEntry("r2", "r1", { role: "toolResult", toolCallId: "call_2", content: "ok" }),
    messageEntry("a2", "r2", { role: "assistant", content: [{ type: "text", text: "the secret later text" }] }),
  ]);

  const whole = await user.call("threads.fork", { threadId: source.id });
  expect(whole).toMatchObject({
    title: "Fix the cart (fork)",
    titleSource: "placeholder",
    workspaceId,
    forkedFrom: { threadId: source.id, title: "Fix the cart" },
  });
  const wholeDir = kernel.threads.require(whole.id).sessionDir;
  const [wholeFile] = readdirSync(wholeDir);
  const copied = readFileSync(join(wholeDir, wholeFile ?? ""), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  expect(copied[0]).toMatchObject({
    type: "session",
    parentSession: file,
    cwd: kernel.workspaces.require(workspaceId).path,
  });
  expect(copied[0].id).not.toBe("S");
  expect(copied.slice(1).map((entry) => entry.id)).toEqual(["u1", "a1", "r1", "r2", "a2"]);

  const cut = await user.call("threads.fork", { threadId: source.id, entryId: "a1" });
  expect(cut.forkedFrom).toEqual({ threadId: source.id, title: "Fix the cart", entryId: "a1" });
  const cutDir = kernel.threads.require(cut.id).sessionDir;
  // Written aside, then renamed: one session file, no partial one left.
  expect(readdirSync(cutDir)).toHaveLength(1);
  const cutEntries = readFileSync(join(cutDir, readdirSync(cutDir)[0] ?? ""), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line).id);
  expect(cutEntries.slice(1)).toEqual(["u1", "a1", "r1", "r2"]);
  // The fork's search does not find what came after its entry.
  const { results } = await user.call("threads.search", { query: "secret later" });
  expect(results.map((result) => result.threadId).sort()).toEqual([source.id, whole.id].sort());

  const atUser = await user.call("threads.fork", { threadId: source.id, entryId: "u1" });
  expect(atUser.forkedFrom).toEqual({
    threadId: source.id,
    title: "Fix the cart",
    entryId: "u1",
    message: "Fix the cart",
  });
  expect(await failure(user.call("threads.fork", { threadId: source.id, entryId: "nope" }))).toBe("not_found");

  // An agent's fork has its creator's approvals, not the source's looser ones (DMN-956).
  const careful = await user.call("threads.create", {
    workspace: { id: workspaceId },
    title: "careful",
    approvalMode: "always-ask",
  });
  user.subscribe(INDEX_TOPIC);
  user.subscribe(threadTopic(careful.id));
  await user.call("thread.prompt", {
    threadId: careful.id,
    text: `call threads.fork ${JSON.stringify({ threadId: source.id })}`,
  });
  // The agent's reply comes once `threads.fork` answered: the fork is stored with its mode.
  await until(user, "the agent's reply", (model) => (model.thread(careful.id)?.state.transcript.length ?? 0) === 2);
  const agentFork = () =>
    [...user.model.index.threads.values()].find(
      (summary) => summary.provenance.createdBy.kind === "thread" && summary.forkedFrom?.threadId === source.id,
    );
  await until(user, "the agent's fork", () => agentFork()?.approvalMode !== undefined);
  expect(agentFork()?.approvalMode).toBe("always-ask");
  expect(whole.approvalMode).toBeUndefined();
  expect(forkTitle("  ")).toBe("Fork");

  // The fork shows its copied conversation before its host ever ran.
  user.subscribe(threadTopic(cut.id));
  await until(user, "the fork's history", (model) => model.thread(cut.id)?.state.transcript.length === 4);
});

// spec: DMN-1072
test("threads.fork keeps tool results through usage entries on the same branch", async () => {
  const { test: daemon, kernel } = await started();
  const user = client(daemon);
  const [workspaceId] = await workspaceIds(user);
  if (workspaceId === undefined) throw new Error("no workspace");
  const source = await user.call("threads.create", { workspace: { id: workspaceId }, title: "Tools" });
  const calls = [
    { type: "text", text: "I'll check both files." },
    { type: "toolCall", id: "call_1", name: "read", arguments: { path: "first.txt" } },
    { type: "toolCall", id: "call_2", name: "read", arguments: { path: "second.txt" } },
  ];
  const usage = (id: string, parentId: string) => ({
    type: "usage",
    id,
    parentId,
    timestamp: new Date(0).toISOString(),
    kind: "title",
    provider: "faux",
    model: "faux-1",
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { total: 0 } },
  });
  const result = (id: string, parentId: string, toolCallId: string) =>
    messageEntry(id, parentId, { role: "toolResult", toolCallId, content: [{ type: "text", text: "ok" }] });
  writeSession(kernel.threads.require(source.id).sessionDir, "2026-01-01_tools.jsonl", "S", [
    messageEntry("u", null, { role: "user", content: "Check both files" }),
    messageEntry("a", "u", { role: "assistant", content: calls }),
    usage("metadataOnly", "a"),
    usage("sideUsage", "a"),
    usage("usage1", "a"),
    result("main1", "usage1", "call_1"),
    result("side", "sideUsage", "call_2"),
    messageEntry("later", "main1", { role: "assistant", content: calls.slice(2) }),
    result("unrelated", "later", "call_2"),
    usage("usage2", "main1"),
    usage("usage3", "usage2"),
    result("main2", "usage3", "call_2"),
    usage("after", "main2"),
  ]);

  const fork = await user.call("threads.fork", { threadId: source.id, entryId: "a" });
  const dir = kernel.threads.require(fork.id).sessionDir;
  const copied = readFileSync(join(dir, readdirSync(dir)[0] ?? ""), "utf8")
    .trim()
    .split("\n")
    .slice(1)
    .map((line) => JSON.parse(line));
  expect(copied.map((entry) => entry.id)).toEqual(["u", "a", "usage1", "main1", "usage2", "usage3", "main2"]);
  expect(copied[1]?.message.content).toEqual(calls);
});

// spec: DMN-1072
test("a fork shows on the index only once its whole session is in place", async () => {
  const { test: daemon, kernel } = await started();
  const user = client(daemon);
  const [workspaceId] = await workspaceIds(user);
  if (workspaceId === undefined) throw new Error("no workspace");
  const source = await user.call("threads.create", { workspace: { id: workspaceId }, title: "big" });
  // Long enough that copying it takes many turns of the event loop.
  const messages = Array.from({ length: 3_000 }, (_, index) =>
    messageEntry(`m${index}`, index === 0 ? null : `m${index - 1}`, {
      role: index % 2 === 0 ? "user" : "assistant",
      content: [{ type: "text", text: `message ${index} ${"x".repeat(200)}` }],
    }),
  );
  writeSession(kernel.threads.require(source.id).sessionDir, "2026-01-01_big.jsonl", "B", messages);
  user.subscribe(INDEX_TOPIC);
  await until(user, "the index", (model) => model.index.threads.has(source.id));
  // When the fork first shows, its session file is there: subscribing then shows its whole history.
  let filesWhenShown: string[] | undefined;
  let forkId: string | undefined;
  const seen = until(user, "the fork on the index", (model) => {
    const fork = [...model.index.threads.values()].find((summary) => summary.forkedFrom?.threadId === source.id);
    if (fork !== undefined && filesWhenShown === undefined) {
      forkId = fork.id;
      filesWhenShown = readdirSync(kernel.threads.require(fork.id).sessionDir).filter((name) =>
        name.endsWith(".jsonl"),
      );
      user.subscribe(threadTopic(fork.id));
    }
    return fork !== undefined;
  });
  await user.call("threads.fork", { threadId: source.id });
  await seen;
  expect(filesWhenShown).toHaveLength(1);
  await until(user, "the fork's history", (model) => model.thread(forkId ?? "")?.state.transcript.length === 3_000);
});

// spec: DMN-216
// spec: DMN-217
// spec: DMN-218
// spec: PRT-127
test("the prompt history keeps the user's admitted messages, ranked for a thread and its workspace", async () => {
  const { test: daemon } = await started();
  const user = client(daemon);
  const [alpha, beta] = await workspaceIds(user);
  if (alpha === undefined || beta === undefined) throw new Error("two workspaces expected");
  const here = await user.call("threads.create", { workspace: { id: alpha }, prompt: "first in alpha" });
  const there = await user.call("threads.create", { workspace: { id: beta }, prompt: "first in beta" });
  await user.call("thread.prompt", { threadId: here.id, text: "Second in ALPHA" });
  await user.call("thread.follow_up", { threadId: there.id, text: "follow beta" });
  await user.call("thread.prompt", { threadId: here.id, text: "   " }).catch(() => undefined);
  await failure(user.call("thread.prompt", { threadId: here.id, text: "refuse" }));

  const all = (await user.call("prompts.history", {})).prompts.map((prompt) => prompt.text);
  expect(all).toEqual(["follow beta", "Second in ALPHA", "first in beta", "first in alpha"]);
  const ranked = await user.call("prompts.history", { threadId: there.id, workspaceId: alpha });
  expect(ranked.prompts.map((prompt) => prompt.text)).toEqual([
    "follow beta",
    "first in beta",
    "Second in ALPHA",
    "first in alpha",
  ]);
  const found = await user.call("prompts.history", { query: "alpha", limit: 1 });
  expect(found.prompts).toEqual([
    { text: "Second in ALPHA", threadId: here.id, workspaceId: alpha, at: expect.any(Number) },
  ]);
  // Sent again: one entry, moved to the newest place.
  await user.call("thread.prompt", { threadId: there.id, text: "first in alpha" });
  const again = (await user.call("prompts.history", {})).prompts;
  expect(again.map((prompt) => prompt.text)).toEqual([
    "first in alpha",
    "follow beta",
    "Second in ALPHA",
    "first in beta",
  ]);
  expect(again[0]?.threadId).toBe(there.id);
});

/** Has the agent of `threadId` start `sleep 30` as a background job (through the fake host's `call`); its id. */
async function agentJob(user: Client, threadId: string, workspaceId: string, turn: number): Promise<string> {
  const params = { workspaceId, command: "sleep 30", toolCallId: `call_${turn}` };
  user.subscribe(threadTopic(threadId));
  await user.call("thread.prompt", { threadId, text: `call jobs.start ${JSON.stringify(params)}` });
  await until(user, "the started job", (model) => (model.thread(threadId)?.state.transcript.length ?? 0) === 2 * turn);
  const reply = user.model.thread(threadId)?.state.transcript.at(-1)?.message;
  const content = reply !== undefined && "content" in reply && Array.isArray(reply.content) ? reply.content : [];
  const text = content.map((block) => ("text" in block ? String(block.text) : "")).join("");
  return (JSON.parse(text) as { id: string }).id;
}

/** The job's state once it is not `running`, asking until it ended. */
async function ended(user: Client, jobId: string): Promise<string> {
  const settle = async () => {
    for (;;) {
      const { state } = await user.call("jobs.output", { jobId });
      if (state !== "running") return state;
    }
  };
  return await within(`the end of job ${jobId}`, settle());
}

// spec: DMN-1075
test("closing a thread whose agent's jobs still run asks for kill or keep", async () => {
  const { test: daemon } = await started();
  const user = client(daemon);
  const [workspaceId] = await workspaceIds(user);
  if (workspaceId === undefined) throw new Error("no workspace");
  const killed = await user.call("threads.create", { workspace: { id: workspaceId }, title: "kill" });
  const job = await agentJob(user, killed.id, workspaceId, 1);
  const refused = await user.call("threads.delete", { threadId: killed.id }).catch((error) => error);
  expect(
    refused instanceof CallError && refused.failure.kind === "daemon" ? refused.failure.error : undefined,
  ).toMatchObject({
    code: "conflict",
    details: {
      runs: [{ id: job, status: "running", command: "sleep 30", startedBy: { kind: "thread", threadId: killed.id } }],
    },
  });
  expect(await failure(user.call("threads.archive", { threadId: killed.id }))).toBe("conflict");
  await user.call("threads.archive", { threadId: killed.id, jobs: "kill" });
  expect(await ended(user, job)).toBe("cancelled");
  await user.call("threads.delete", { threadId: killed.id });

  const kept = await user.call("threads.create", { workspace: { id: workspaceId }, title: "keep" });
  const survivor = await agentJob(user, kept.id, workspaceId, 1);
  await user.call("threads.delete", { threadId: kept.id, jobs: "keep" });
  expect((await user.call("jobs.output", { jobId: survivor })).state).toBe("running");
  await user.call("jobs.kill", { jobId: survivor });
  expect(await ended(user, survivor)).toBe("cancelled");
});
