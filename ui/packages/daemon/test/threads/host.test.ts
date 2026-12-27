// Thread operations on real thread hosts (pi sessions on a scripted model, port 0, a temporary directory): the session
// tree with labels and navigation, the composer's `!command`, the session's facts, aborting with the queued messages
// given back, generated titles, and turns a daemon stop or a crashing host interrupted, resumed with a notice.

import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { INDEX_TOPIC, type ThreadSummary, threadTopic } from "@omfp/protocol";
import type { Client } from "../../../client/src/index.ts";
import { CRASH_RESUME_NOTICE, RESUME_NOTICE } from "../../src/features/threads/interrupted.ts";
import type { DaemonOptions } from "../../src/index.ts";
import { imageKey } from "../../src/kernel/thread-images.ts";
import { captureLiveProcess, isSameLiveProcess, processesStillLive } from "../fixtures/process-identity.ts";
import { type TestDaemon, until, within } from "../kernel/support.ts";
import { disposal } from "./disposal.ts";
import { SLOW_SUMMARY } from "./faux-ops.ts";
import { cleanup, client, started, workspaceIds } from "./support.ts";

afterEach(cleanup);
// Real thread hosts: a start and a few model turns each.
setDefaultTimeout(20_000);

const REAL: Partial<DaemonOptions> = {
  threadHost: new URL("../../src/hosts/thread.ts", import.meta.url),
  workspaceHost: new URL("../../src/hosts/workspace.ts", import.meta.url),
  model: { faux: new URL("./faux-ops.ts", import.meta.url).pathname },
  timing: { deadlineMs: 10_000, heartbeatMs: 1_000, maxRestarts: 3, restartWindowMs: 60_000 },
};

/** The role and text of every transcript message. */
function transcript(user: Client, threadId: string): string[] {
  return (user.model.thread(threadId)?.state.transcript ?? []).map(({ message }) => {
    const record = message as Record<string, unknown>;
    if (record.role === "bashExecution") return `bash ${String(record.command)}: ${String(record.output).trim()}`;
    const content = record.content;
    const text = Array.isArray(content)
      ? content.map((block) => (typeof block.text === "string" ? block.text : "")).join("")
      : String(content);
    return `${String(record.role)}: ${text}`;
  });
}

/** A thread with the real host that answered `prompt`, followed on `user`. */
async function answered(user: Client, workspaceId: string, prompt: string): Promise<ThreadSummary> {
  const thread = await user.call("threads.create", { workspace: { id: workspaceId }, prompt });
  user.subscribe(threadTopic(thread.id));
  await until(user, "the answer", (model) => {
    const state = model.thread(thread.id)?.state;
    return state?.settled === true && state.transcript.length === 2;
  });
  return thread;
}

async function setup(
  reuse?: TestDaemon,
  overrides: Partial<DaemonOptions> = {},
): Promise<{ daemon: TestDaemon; user: Client; workspaceId: string }> {
  const { test: daemon } = await started({ ...REAL, ...overrides }, reuse);
  const user = client(daemon);
  const [workspaceId] = await workspaceIds(user);
  if (workspaceId === undefined) throw new Error("no workspace");
  return { daemon, user, workspaceId };
}

// spec: DMN-1451
// spec-platform: linux
test.skipIf(process.platform !== "linux")(
  "pi bash and thread.bash start with the maximum OOM score adjustment",
  async () => {
    const { user, workspaceId } = await setup(undefined, {
      model: { faux: new URL("../approvals/faux-bash.ts", import.meta.url).pathname },
    });
    const command = "IFS= read -r score < /proc/self/oom_score_adj; printf '%s\\n' \"$score\"";
    const thread = await user.call("threads.create", { workspace: { id: workspaceId }, prompt: command });
    user.subscribe(threadTopic(thread.id));
    await until(
      user,
      "the bash tool to finish",
      (model) =>
        model.thread(thread.id)?.state.settled === true &&
        transcript(user, thread.id).at(-1)?.startsWith("assistant: ran:") === true,
    );
    expect(transcript(user, thread.id).at(-1)).toContain("1000");
    expect(await user.call("thread.bash", { threadId: thread.id, command })).toMatchObject({
      exitCode: 0,
      output: "1000\n",
    });
  },
);

interface TreeNode {
  entry: { id: string; type: string; parentId: string | null; message?: { role: string } };
  children: TreeNode[];
  label?: string;
}

function flatten(nodes: TreeNode[]): TreeNode[] {
  return nodes.flatMap((node) => [node, ...flatten(node.children)]);
}

// spec: DMN-1064
// spec: DMN-1065
test("the session tree is read, labelled and navigated", async () => {
  const { user, workspaceId } = await setup();
  user.subscribe(INDEX_TOPIC);
  const thread = await answered(user, workspaceId, "hello");
  await until(user, "the generated title", (model) => model.index.threads.get(thread.id)?.titleSource === "generated");
  const tree = (await user.call("thread.tree", { threadId: thread.id })) as { tree: TreeNode[]; leafId: string };
  const nodes = flatten(tree.tree);
  const userEntry = nodes.find((node) => node.entry.message?.role === "user")?.entry;
  const entry = (id: string | null) => nodes.find((node) => node.entry.id === id)?.entry;
  const leaf = entry(tree.leafId);
  // Title usage may be appended before or after the turn's answer; it is not a conversation message.
  expect((leaf?.type === "usage" ? entry(leaf.parentId) : leaf)?.message?.role).toBe("assistant");
  if (userEntry === undefined) throw new Error("no user entry");

  await user.call("thread.label", { threadId: thread.id, entryId: userEntry.id, label: " start " });
  const labelled = (await user.call("thread.tree", { threadId: thread.id })) as { tree: TreeNode[] };
  expect(flatten(labelled.tree).find((node) => node.entry.id === userEntry.id)?.label).toBe("start");

  const moved = await user.call("thread.navigate", { threadId: thread.id, entryId: userEntry.id });
  expect(moved).toEqual({ cancelled: false, editorText: "hello" });
  await until(user, "the branch's history", (model) => model.thread(thread.id)?.state.transcript.length === 0);
  const after = (await user.call("thread.tree", { threadId: thread.id })) as { leafId: string | null };
  expect(after.leafId).toBe(userEntry.parentId);
  const missing = await user.call("thread.label", { threadId: thread.id, entryId: "nope" }).catch((error) => error);
  expect(String(missing)).toContain("nope");
});

// spec: DMN-1066
// spec: DMN-1067
test("a `!command` runs in the session without a turn, and the session reports its facts", async () => {
  const { user, workspaceId } = await setup();
  const thread = await answered(user, workspaceId, "hello");
  const run = await user.call("thread.prompt", { threadId: thread.id, text: "!echo from-bash" });
  expect(run.agentInvoked).toBe(false);
  await until(user, "the bash message", (model) => model.thread(thread.id)?.state.transcript.length === 3);
  expect(transcript(user, thread.id)).toEqual([
    "user: hello",
    "assistant: you said hello",
    "bash echo from-bash: from-bash",
  ]);
  const direct = (await user.call("thread.bash", {
    threadId: thread.id,
    command: "pwd",
    excludeFromContext: true,
  })) as {
    output: string;
    exitCode: number;
  };
  expect(direct).toMatchObject({
    exitCode: 0,
    output: `${(await user.call("workspaces.list", {})).workspaces[0]?.path}\n`,
  });

  const session = await user.call("thread.session", { threadId: thread.id });
  expect(session).toMatchObject({
    threadId: thread.id,
    workspaceId,
    model: "faux/faux-1",
    settled: true,
    needsAttention: false,
    process: { state: "running" },
    usage: { cost: 0 },
  });
  expect(typeof session.sessionId).toBe("string");
  expect(session.sessionFile).toContain(session.sessionDir);
  expect(session.messageCount).toBe(4);
  expect(session.usage?.tokens.total).toBeGreaterThan(0);
  const commands = (await user.call("thread.commands", { threadId: thread.id })) as { commands: unknown[] };
  expect(Array.isArray(commands.commands)).toBe(true);

  await user.call("thread.stop", { threadId: thread.id });
  const stopped = await user.call("thread.session", { threadId: thread.id });
  expect(stopped.usage).toBeUndefined();
  expect(stopped.sessionId).toBe(session.sessionId);
  expect(await user.call("thread.commands", { threadId: thread.id })).toEqual({
    commands: user.model.thread(thread.id)?.state.commands ?? [],
  });
});

// spec: DMN-1449
test.each([
  ["true", 16_384],
  ["{ reserveTokens: 8_000 }", 8_000],
  ["false", undefined],
] as const)(
  "the live context reports pi's auto-compaction threshold with agents.compaction = %s",
  async (setting, reserve) => {
    const { daemon, user, workspaceId } = await setup();
    const workspaceInit = join(daemon.workspaces[0] ?? "", ".omfp");
    mkdirSync(workspaceInit, { recursive: true });
    writeFileSync(
      join(workspaceInit, "init.ts"),
      `export default (ctx) => { ctx.settings({ agents: { compaction: ${setting} } }); };`,
    );
    await user.call("workspaces.reload_init", { workspaceId });
    const thread = await answered(user, workspaceId, "hello");
    const params = { threadId: thread.id };
    const { usage } = await user.call("thread.session", params);
    const context = usage?.context;
    if (context == null) throw new Error("no context usage");
    expect(context.contextWindow).toBeGreaterThan(16_384);
    expect(context.compactionThresholdTokens).toBe(reserve === undefined ? undefined : context.contextWindow - reserve);
    expect(await user.call("thread.state", params)).toMatchObject({ contextUsage: context });
  },
);

// spec: DMN-1190
test("Abort ends a running `!command`, which answers at once instead of when it would have ended", async () => {
  const { user, workspaceId } = await setup();
  const thread = await answered(user, workspaceId, "hello");
  const folder = (await user.call("workspaces.list", {})).workspaces[0]?.path as string;
  const marker = join(folder, "bash-started");
  const begun = Promise.withResolvers<void>();
  const watcher = watch(folder, () => {
    if (existsSync(marker)) begun.resolve();
  });
  const run = user.call("thread.prompt", { threadId: thread.id, text: "!touch bash-started && sleep 60" });
  await begun.promise;
  watcher.close();
  await user.call("thread.abort", { threadId: thread.id });
  expect((await run).agentInvoked).toBe(false);
});

// spec: DMN-1068
test("follow-ups and steers are queued while a run works, edited, and given back by an abort", async () => {
  const { user, workspaceId } = await setup();
  const thread = await user.call("threads.create", { workspace: { id: workspaceId }, prompt: "hang" });
  user.subscribe(threadTopic(thread.id));
  await until(user, "the run", (model) => model.thread(thread.id)?.state.settled === false);
  await user.call("thread.follow_up", { threadId: thread.id, text: "later please" });
  await user.call("thread.follow_up", { threadId: thread.id, text: "drop me" });
  await user.call("thread.steer", { threadId: thread.id, text: "now please" });
  const queue = () => user.model.thread(thread.id)?.state.queue;
  await until(user, "the queue", () => queue()?.follow_up.length === 2 && queue()?.steering.length === 1);
  expect(await user.call("thread.queue.remove", { threadId: thread.id, message: "drop me" })).toEqual({
    removed: true,
  });
  await until(user, "the removal", () => queue()?.follow_up.length === 1);
  const missing = await user.call("thread.queue.remove", { threadId: thread.id, message: "nope" }).catch((e) => e);
  expect(String(missing)).toContain("not queued");
  expect(await user.call("thread.queue.promote", { threadId: thread.id, message: "later please" })).toEqual({
    promoted: true,
  });
  await until(user, "the promotion", () => queue()?.follow_up.length === 0 && queue()?.steering.length === 2);
  const restored = await user.call("thread.abort", { threadId: thread.id });
  expect(restored).toEqual({ steering: [{ text: "now please" }, { text: "later please" }], followUp: [] });
  await until(user, "the settled thread", (model) => model.thread(thread.id)?.state.settled === true);
});

// spec: PRT-622
test("steer onlyWhileRunning refuses an idle agent without starting a turn", async () => {
  const { user, workspaceId } = await setup();
  const thread = await answered(user, workspaceId, "hello");
  const params = { threadId: thread.id };
  const before = await user.call("thread.session", params);
  await expect(
    user.call("thread.steer", { ...params, text: "not a new turn", onlyWhileRunning: true }),
  ).rejects.toMatchObject({ failure: { error: { code: "conflict", message: "thread is not running" } } });
  expect(await user.call("thread.session", params)).toMatchObject({ settled: true, messageCount: before.messageCount });
  expect(transcript(user, thread.id)).toEqual(["user: hello", "assistant: you said hello"]);

  await user.call("thread.steer", { ...params, text: "ordinary steer", onlyWhileRunning: false });
  await until(user, "the ordinary steer's answer", (model) => {
    const state = model.thread(thread.id)?.state;
    return state?.settled === true && state.transcript.length === 4;
  });
  expect(transcript(user, thread.id).slice(2)).toEqual(["user: ordinary steer", "assistant: you said ordinary steer"]);

  await user.call("thread.stop", params);
  await expect(
    user.call("thread.steer", { ...params, text: "still no turn", onlyWhileRunning: true }),
  ).rejects.toMatchObject({
    failure: { error: { code: "conflict" } },
  });
  expect(await user.call("thread.session", params)).toMatchObject({ process: { state: "stopped" } });
});

// spec: PRT-622
test("steer onlyWhileRunning queues unexpanded text in the running agent's steering queue", async () => {
  const { daemon, user, workspaceId } = await setup();
  const agentDir = join(daemon.dataDir, "pi-agent");
  const prompts = join(agentDir, "prompts");
  mkdirSync(prompts, { recursive: true });
  writeFileSync(join(prompts, "rewrite.md"), "Expanded template.");
  const extensions = join(agentDir, "extensions");
  mkdirSync(extensions, { recursive: true });
  writeFileSync(
    join(extensions, "queue-extra.ts"),
    `export default (pi) => {
      pi.registerCommand("queue-extra", {
        handler: () => pi.sendUserMessage("From extension.", { deliverAs: "steer" }),
      });
    };`,
  );
  const go = join(daemon.dir, "go");
  const thread = await user.call("threads.create", { workspace: { id: workspaceId }, prompt: `hold ${go}` });
  const params = { threadId: thread.id };
  user.subscribe(threadTopic(thread.id));
  const literal = ["  ordinary text \n", "/rewrite", "/queue-extra", "!echo not a shell command"];
  try {
    await until(user, "the run", (model) => model.thread(thread.id)?.state.settled === false);
    expect(await user.call("thread.commands", params)).toMatchObject({
      commands: expect.arrayContaining([expect.objectContaining({ name: "rewrite", source: "prompt" })]),
    });
    for (const text of literal) {
      await user.call("thread.steer", { ...params, text, onlyWhileRunning: true });
    }
    await user.call("thread.steer", { ...params, text: "/rewrite" });
    await user.call("thread.steer", { ...params, text: "/queue-extra" });
    const queue = () => user.model.thread(thread.id)?.state.queue;
    await until(user, "the steers", () => queue()?.steering.length === literal.length + 2);
    expect(queue()?.steering).toEqual([...literal, "Expanded template.", "From extension."]);
    // An unrelated queue edit must not re-interpret literal messages it puts back.
    for (const message of ["Expanded template.", "From extension."]) {
      await user.call("thread.queue.remove", { ...params, queue: "steering", message });
    }
    await until(user, "the edited queue", () => queue()?.steering.length === literal.length);
    expect(queue()?.steering).toEqual(literal);
  } finally {
    writeFileSync(go, "");
  }
  await until(user, "the steered answer", (model) => model.thread(thread.id)?.state.settled === true);
  expect(transcript(user, thread.id).slice(2)).toEqual([
    ...literal.map((text) => `user: ${text}`),
    "assistant: you said !echo not a shell command",
  ]);
});

/**
 * The transcript of a thread held on `hold <go>` while `steers` and `followUps` are queued, then released, once it
 * settled with every queued message answered.
 */
async function queuedRun(
  overrides: Partial<DaemonOptions>,
  steers: string[],
  followUps: string[],
  answered: number,
): Promise<string[]> {
  const { daemon, user, workspaceId } = await setup(undefined, overrides);
  // The workspace's host has loaded the init files: the thread starts with their settings.
  await user.call("workspaces.reload_init", { workspaceId });
  const go = join(daemon.dir, "go");
  const thread = await user.call("threads.create", { workspace: { id: workspaceId }, prompt: `hold ${go}` });
  user.subscribe(threadTopic(thread.id));
  await until(user, "the run", (model) => model.thread(thread.id)?.state.settled === false);
  for (const text of followUps) await user.call("thread.follow_up", { threadId: thread.id, text });
  for (const text of steers) await user.call("thread.steer", { threadId: thread.id, text });
  const queue = () => user.model.thread(thread.id)?.state.queue;
  await until(
    user,
    "the queue",
    () => queue()?.steering.length === steers.length && queue()?.follow_up.length === followUps.length,
  );
  writeFileSync(go, "");
  await until(user, "the queued answers", (model) => {
    const state = model.thread(thread.id)?.state;
    return state?.settled === true && state.transcript.length === 2 + steers.length + followUps.length + answered;
  });
  return transcript(user, thread.id).slice(2);
}

// spec: AGT-506
test("steers queued during a turn go in together after it, follow-ups one per run", async () => {
  expect(await queuedRun({}, ["first steer", "second steer"], ["first later", "second later"], 3)).toEqual([
    "user: first steer",
    "user: second steer",
    "assistant: you said second steer",
    "user: first later",
    "assistant: you said first later",
    "user: second later",
    "assistant: you said second later",
  ]);
});

// spec: AGT-506, DMN-1361
test("agents.queue makes steers go in one per turn and follow-ups all at once", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omfp-config-"));
  try {
    const userInit = join(dir, "init.ts");
    writeFileSync(
      userInit,
      `export default (ctx) => { ctx.settings({ agents: { queue: { steering: "one-at-a-time", followUp: "all" } } }); };`,
    );
    const overrides = { configDir: dir, userInit };
    expect(await queuedRun(overrides, ["first steer", "second steer"], ["first later", "second later"], 3)).toEqual([
      "user: first steer",
      "assistant: you said first steer",
      "user: second steer",
      "assistant: you said second steer",
      "user: first later",
      "user: second later",
      "assistant: you said second later",
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A 1×1 PNG. */
const PNG = {
  type: "image",
  data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  mimeType: "image/png",
};

// spec: DMN-1251
test("a message's images reach the model with its text, a first message of images only included", async () => {
  const { user, workspaceId } = await setup();
  const thread = await user.call("threads.create", { workspace: { id: workspaceId }, images: [PNG] });
  user.subscribe(threadTopic(thread.id));
  const settledWith = (count: number) =>
    until(user, `${count} messages`, (model) => {
      const state = model.thread(thread.id)?.state;
      return state?.settled === true && state.transcript.length === count;
    });
  await settledWith(2);
  await user.call("thread.prompt", { threadId: thread.id, text: "look", images: [PNG, PNG] });
  await settledWith(4);
  // Idle, a follow-up is a plain prompt.
  await user.call("thread.follow_up", { threadId: thread.id, text: "again", images: [PNG] });
  await settledWith(6);
  expect(transcript(user, thread.id)).toEqual([
    "user: ",
    "assistant: you said  and showed image/png",
    "user: look",
    "assistant: you said look and showed image/png, image/png",
    "user: again",
    "assistant: you said again and showed image/png",
  ]);
  const first = user.model.thread(thread.id)?.state.transcript[0]?.message as { content: readonly unknown[] };
  // The topic carries the image by reference (DMN-1697).
  const { data, ...rest } = PNG;
  const hash = imageKey(rest.mimeType, data);
  expect(first.content).toContainEqual({ ...rest, url: expect.stringMatching(new RegExp(`/${thread.id}/${hash}$`)) });

  // `images` as a client could send it, whatever the protocol's type says.
  const refused = (images: unknown, text = "x") =>
    user.call("thread.prompt", { threadId: thread.id, text, images: images as unknown[] }).then(
      () => "accepted",
      (error: unknown) => String(error),
    );
  expect(await refused([{ type: "image", data: "", mimeType: "text/plain" }])).toContain("each of `images`");
  expect(await refused("a.png")).toContain("`images` must be an array");
  expect(await refused([PNG], "!ls")).toContain("takes no images");
});

// spec: DMN-1251
test("queued messages keep their images when the queue is edited", async () => {
  const { daemon, user, workspaceId } = await setup();
  const go = join(daemon.dir, "go");
  const thread = await user.call("threads.create", { workspace: { id: workspaceId }, prompt: `hold ${go}` });
  user.subscribe(threadTopic(thread.id));
  await until(user, "the run", (model) => model.thread(thread.id)?.state.settled === false);
  await user.call("thread.follow_up", { threadId: thread.id, text: "first", images: [PNG] });
  await user.call("thread.follow_up", { threadId: thread.id, text: "drop me" });
  await user.call("thread.follow_up", { threadId: thread.id, text: "second", images: [PNG, PNG] });
  const queue = () => user.model.thread(thread.id)?.state.queue;
  await until(user, "the queue", () => queue()?.follow_up.length === 3);
  await user.call("thread.queue.remove", { threadId: thread.id, message: "drop me" });
  await user.call("thread.queue.promote", { threadId: thread.id, message: "second" });
  await until(user, "the edits", () => queue()?.follow_up.length === 1 && queue()?.steering.length === 1);
  writeFileSync(go, "");
  await until(user, "the queued answers", (model) => {
    const state = model.thread(thread.id)?.state;
    return state?.settled === true && state.transcript.length === 6;
  });
  expect(transcript(user, thread.id)).toEqual([
    `user: hold ${go}`,
    "assistant: held",
    "user: second",
    "assistant: you said second and showed image/png, image/png",
    "user: first",
    "assistant: you said first and showed image/png",
  ]);
});

// spec: DMN-1251, DMN-2042
test("an abort gives the queued messages back with their images, and queue removal returns removed images", async () => {
  const { user, workspaceId } = await setup();
  const thread = await user.call("threads.create", { workspace: { id: workspaceId }, prompt: "hang" });
  user.subscribe(threadTopic(thread.id));
  await until(user, "the run", (model) => model.thread(thread.id)?.state.settled === false);
  await user.call("thread.steer", { threadId: thread.id, text: "edit with pic", images: [PNG] });
  await user.call("thread.follow_up", { threadId: thread.id, text: "look", images: [PNG] });
  await user.call("thread.steer", { threadId: thread.id, text: "now" });
  const queue = () => user.model.thread(thread.id)?.state.queue;
  await until(user, "the queue", () => queue()?.follow_up.length === 1 && queue()?.steering.length === 2);
  expect(
    await user.call("thread.queue.remove", { threadId: thread.id, queue: "steering", message: "edit with pic" }),
  ).toEqual({
    removed: true,
    images: [PNG],
  });
  await until(user, "the removal", () => queue()?.steering.length === 1);
  expect(await user.call("thread.abort", { threadId: thread.id })).toEqual({
    steering: [{ text: "now" }],
    followUp: [{ text: "look", images: [PNG] }],
  });
});

// spec: DMN-1070
test("a first message names the thread, then a generated title replaces the placeholder", async () => {
  const { user, workspaceId } = await setup();
  user.subscribe(INDEX_TOPIC);
  const thread = await user.call("threads.create", {
    workspace: { id: workspaceId },
    prompt: "please fix the shopping cart total when coupons stack",
  });
  expect(thread).toMatchObject({ title: "please fix the shopping cart total…", titleSource: "placeholder" });
  await until(user, "the generated title", (model) => model.index.threads.get(thread.id)?.titleSource === "generated");
  expect(user.model.index.threads.get(thread.id)?.title).toBe("Fixing the shopping cart");

  // A title the user set is never replaced.
  const set = await user.call("threads.create", { workspace: { id: workspaceId }, title: "Mine", prompt: "something" });
  user.subscribe(threadTopic(set.id));
  await until(user, "its answer", (model) => model.thread(set.id)?.state.transcript.length === 2);
  expect(user.model.index.threads.get(set.id)).toMatchObject({ title: "Mine", titleSource: "set" });
});

// spec: DMN-1710
test("stopping the daemon waits for the model runtime's credential writes before the host goes", async () => {
  const { daemon, user, workspaceId } = await setup(undefined, {
    threadHost: new URL("./disposing-host.ts", import.meta.url),
  });
  await answered(user, workspaceId, "hello");
  const agentDir = join(daemon.dataDir, "pi-agent");
  using host = disposal(agentDir, "disposing");
  user.close();
  let stopped = false;
  const stopping = daemon.stop().then(() => {
    stopped = true;
  });
  await within("the thread host to start its final credential write", host.received);
  expect([stopped, existsSync(join(agentDir, "disposed"))]).toEqual([false, false]);
  host.notify();
  await stopping;
  expect(existsSync(join(agentDir, "disposed"))).toBe(true);
});

// spec: DMN-1710
test.each(["thread.stop", "threads.delete"] as const)(
  "after %s, a daemon stop waits for the thread host's drain, held by a credential write, up to drainMs",
  async (method) => {
    const DRAIN_MS = 1_500;
    const { daemon, user, workspaceId } = await setup(undefined, {
      threadHost: new URL("./disposing-host.ts", import.meta.url),
      timing: { ...REAL.timing, deadlineMs: 10_000, drainMs: DRAIN_MS },
    });
    const thread = await answered(user, workspaceId, "hello");
    const agentDir = join(daemon.dataDir, "pi-agent");
    using host = disposal(agentDir, "disposing");
    const draining = performance.now();
    await user.call(method, { threadId: thread.id });
    await within("the thread host to start its final credential write", host.received);
    user.close();
    // The write is never released: only the drain's deadline ends the worker, and the daemon stop waits for it.
    await daemon.stop();
    // drainMs, not the 10 s call deadline, ends the drain.
    const took = performance.now() - draining;
    expect(took).toBeGreaterThanOrEqual(DRAIN_MS - 50);
    expect(took).toBeLessThan(10_000);
    expect(existsSync(join(agentDir, "disposed"))).toBe(false);
  },
);

// spec: DMN-1071
// spec: DMN-371
// spec: DMN-372
// spec: DMN-373
// spec: PRT-229
// spec: PRT-230
test("a turn a daemon stop interrupted is marked across the restart and resumed with a notice", async () => {
  const first = await setup();
  const thread = await first.user.call("threads.create", { workspace: { id: first.workspaceId }, prompt: "hang" });
  first.user.subscribe(threadTopic(thread.id));
  await until(first.user, "the run", (model) => model.thread(thread.id)?.state.settled === false);
  first.user.close();
  await first.daemon.stop();

  const second = await setup(first.daemon);
  second.user.subscribe(INDEX_TOPIC);
  await until(second.user, "the index", (model) => model.index.threads.has(thread.id));
  const marked = second.user.model.index.threads.get(thread.id);
  expect(typeof marked?.interruptedAt).toBe("number");
  expect(marked?.process.state).toBe("stopped");

  const resumed = await second.user.call("thread.resume", { threadId: thread.id });
  expect(resumed.agentInvoked).toBe(true);
  await until(
    second.user,
    "the cleared mark",
    (model) => model.index.threads.get(thread.id)?.interruptedAt === undefined,
  );
  second.user.subscribe(threadTopic(thread.id));
  await until(second.user, "the resumed answer", () =>
    transcript(second.user, thread.id).includes(`assistant: you said ${RESUME_NOTICE}`),
  );
  const again = await second.user.call("thread.resume", { threadId: thread.id }).catch((error) => error);
  expect(String(again)).toContain("no interrupted turn");
});

// spec: DMN-1071
// spec: DMN-374
test("a host crashing mid-turn marks the turn, a stop does not, and a message clears the mark", async () => {
  const { user, workspaceId } = await setup();
  user.subscribe(INDEX_TOPIC);
  const stopped = await user.call("threads.create", { workspace: { id: workspaceId }, prompt: "hang" });
  user.subscribe(threadTopic(stopped.id));
  await until(user, "the run", (model) => model.thread(stopped.id)?.state.settled === false);
  await user.call("thread.stop", { threadId: stopped.id });
  await until(user, "the stop", (model) => model.thread(stopped.id)?.state.process.state === "stopped");
  expect(user.model.index.threads.get(stopped.id)?.interruptedAt).toBeUndefined();

  const crashed = await user.call("threads.create", { workspace: { id: workspaceId }, prompt: "crash" });
  user.subscribe(threadTopic(crashed.id));
  await until(user, "the mark", (model) => typeof model.index.threads.get(crashed.id)?.interruptedAt === "number");
  await until(user, "the restarted host", (model) => model.thread(crashed.id)?.state.process.state === "running");
  await user.call("thread.resume", { threadId: crashed.id });
  await until(user, "the crash notice's answer", () =>
    transcript(user, crashed.id).includes(`assistant: you said ${CRASH_RESUME_NOTICE}`),
  );
  expect(user.model.index.threads.get(crashed.id)?.interruptedAt).toBeUndefined();
});

// spec: DMN-1074
// spec: DMN-1069
test("a thread restarts, compacts, reports its model, and cannot move while it works", async () => {
  const { user, workspaceId } = await setup();
  const thread = await answered(user, workspaceId, "hello");
  const state = (await user.call("thread.state", { threadId: thread.id })) as Record<string, unknown>;
  expect(state.model).toMatchObject({ provider: "faux", id: "faux-1" });
  expect(typeof state.thinkingLevel).toBe("string");

  await user.call("thread.prompt", { threadId: thread.id, text: "long" });
  await until(user, "the long answer", (model) => {
    const current = model.thread(thread.id)?.state;
    return current?.settled === true && current.transcript.length === 4;
  });
  const compacted = (await user.call("thread.compact", { threadId: thread.id, instructions: "keep it short" })) as {
    summary: string;
    tokensBefore: number;
  };
  expect(typeof compacted.summary).toBe("string");
  expect(compacted.tokensBefore).toBeGreaterThan(0);

  await user.call("thread.restart", { threadId: thread.id });
  await until(user, "the restarted host", (model) => model.thread(thread.id)?.state.process.state === "running");

  const working = await user.call("threads.create", { workspace: { id: workspaceId }, prompt: "hang" });
  user.subscribe(threadTopic(working.id));
  await until(user, "the run", (model) => model.thread(working.id)?.state.settled === false);
  const [, other] = (await user.call("workspaces.list", {})).workspaces.map((workspace) => workspace.id);
  const refused = await user
    .call("threads.reorder", { threadId: working.id, workspaceId: other ?? "" })
    .catch((error) => error);
  expect(String(refused)).toContain("cannot move now");
});

// spec: DMN-1066
test("a shell command outlasting the host's call deadline still answers with its result", async () => {
  const { user, workspaceId } = await setup(undefined, {
    timing: { deadlineMs: 1_500, heartbeatMs: 300, maxRestarts: 3, restartWindowMs: 60_000 },
  });
  const thread = await answered(user, workspaceId, "hello");
  const result = (await user.call("thread.bash", { threadId: thread.id, command: "sleep 2 && echo slow" })) as {
    output: string;
    exitCode: number;
  };
  expect(result).toMatchObject({ exitCode: 0, output: "slow\n" });
  const prompted = await user.call("thread.prompt", { threadId: thread.id, text: "!sleep 2 && echo again" });
  expect(prompted.agentInvoked).toBe(false);
  await until(user, "the composer command's card", () =>
    transcript(user, thread.id).includes("bash sleep 2 && echo again: again"),
  );
});

// spec: DMN-1066
test("the process exit check distinguishes a recycled PID and a zombie from the original live process", () => {
  // Same PID throughout, with a command name that includes a space, closing parenthesis and newline.
  const stat = (state: string, startTime: string): string =>
    `123 (shell) name\n) ${state} ${"0 ".repeat(18)}${startTime} 0\n`;
  let record = stat("S", "12345");
  const readStat = (pid: number) => {
    expect(pid).toBe(123);
    return record;
  };
  const original = captureLiveProcess(123, readStat);
  expect(original).toEqual({ pid: 123, startTime: "12345" });
  record = stat("R", "12345");
  expect(isSameLiveProcess(original, readStat)).toBe(true);
  record = stat("R", "12346");
  expect(isSameLiveProcess(original, readStat)).toBe(false);
  record = stat("Z", "12345");
  expect(isSameLiveProcess(original, readStat)).toBe(false);
});

// spec: DMN-1066
// spec-platform: linux
test.skipIf(process.platform !== "linux")("stopping or deleting a thread ends its running shell command", async () => {
  const { user, workspaceId } = await setup();
  const folder = (await user.call("workspaces.list", {})).workspaces[0]?.path ?? "";
  for (const method of ["thread.stop", "threads.delete"] as const) {
    const thread = await answered(user, workspaceId, "hello");
    const pidName = `pid-${method}`;
    const pidFile = join(folder, pidName);
    // Its shell, in its own process group, outlives the worker unless the host ends it.
    user
      .call("thread.bash", { threadId: thread.id, command: `echo $$ > ${pidName}; while :; do sleep 0.05; done` })
      .catch(() => {});
    const startDeadline = Date.now() + 5_000;
    let pid = 0;
    while (Date.now() < startDeadline) {
      pid = existsSync(pidFile) ? Number(readFileSync(pidFile, "utf8")) : 0;
      if (Number.isSafeInteger(pid) && pid > 0) break;
      await Bun.sleep(20);
    }
    if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error("shell did not report its PID");
    const shell = captureLiveProcess(pid);

    await user.call(method, { threadId: thread.id });
    expect(await processesStillLive([shell])).toEqual([]);
  }
});

// spec: DMN-1076
test("a compaction outlasting the host's call deadline still answers with its result", async () => {
  const { user, workspaceId } = await setup(undefined, {
    timing: { deadlineMs: 1_500, heartbeatMs: 300, maxRestarts: 3, restartWindowMs: 60_000 },
  });
  const thread = await answered(user, workspaceId, "long");
  const compacted = (await user.call("thread.compact", { threadId: thread.id, instructions: SLOW_SUMMARY })) as {
    summary: string;
  };
  expect(compacted.summary).toContain("A slow summary.");
});

// spec: DMN-1069
test("a thread whose shell command still runs cannot move to another workspace", async () => {
  const { user, workspaceId } = await setup();
  const thread = await answered(user, workspaceId, "hello");
  const [, other] = (await user.call("workspaces.list", {})).workspaces.map((workspace) => workspace.id);
  const running = user.call("thread.bash", { threadId: thread.id, command: "sleep 1 && echo done" });
  const refused = await user
    .call("threads.reorder", { threadId: thread.id, workspaceId: other ?? "" })
    .catch((error: unknown) => error);
  expect(String(refused)).toContain("cannot move now");
  expect(await running).toMatchObject({ exitCode: 0, output: "done\n" });
  await user.call("threads.reorder", { threadId: thread.id, workspaceId: other ?? "" });
});
