// A `task` item's `budget` and `effort`, through a real daemon (real thread and workspace hosts, the scripted model of
// `faux-budget.ts`, which has thinking levels): a child past its budget is told once to wrap up, then stopped, its
// result saying why, at the shares of the budget the workspace's `agents.subagents` sets; a child's effort is the
// thinking level of its requests; the card shows both.

import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isObject, type ThreadState } from "@omfp/core";
import { INDEX_TOPIC, threadTopic } from "@omfp/protocol";
import { type Client, type ModelView, systemTimer } from "../../../client/src/index.ts";
import { cleanup, client as connect, started } from "../threads/support.ts";

// Every test starts a parent and its child, each a worker running pi.
setDefaultTimeout(60_000);

const MODEL = { faux: new URL("./faux-budget.ts", import.meta.url).pathname };
const LIMITED_MODEL = { faux: new URL("./faux-budget-limited.ts", import.meta.url).pathname };
/** A guard against a hung daemon: the test fails after it, it never waits for it. */
const GUARD_MS = 30_000;

afterEach(cleanup);

/** A daemon with real hosts on the scripted model, the workspace's `.omfp/init.ts` `init`, and a parent running `prompt`. */
async function parentRunning(
  prompt: string,
  init?: string,
  thinkingLevel?: string,
  model = MODEL,
): Promise<{ user: Client; parentId: string }> {
  const { test } = await started({
    threadHost: new URL("../../src/hosts/thread.ts", import.meta.url),
    workspaceHost: new URL("../../src/hosts/workspace.ts", import.meta.url),
    model,
    timing: { deadlineMs: 10_000, heartbeatMs: 1_000, maxRestarts: 0, restartWindowMs: 60_000 },
  });
  const user = connect(test);
  user.subscribe(INDEX_TOPIC);
  const [workspace] = (await user.call("workspaces.list", {})).workspaces;
  if (workspace === undefined) throw new Error("no workspace");
  if (init !== undefined) {
    const folder = test.workspaces[0] ?? "";
    mkdirSync(join(folder, ".omfp"), { recursive: true });
    writeFileSync(join(folder, ".omfp", "init.ts"), init);
    await user.call("workspaces.reload_init", { workspaceId: workspace.id });
  }
  const parent = await user.call("threads.create", {
    workspace: { id: workspace.id },
    prompt,
    ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
  });
  user.subscribe(threadTopic(parent.id));
  return { user, parentId: parent.id };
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

/** The text of the last assistant message of `state`. */
function lastReply(state: ThreadState | undefined): string {
  const last = state?.transcript.findLast((entry) => entry.message.role === "assistant")?.message;
  return Array.isArray(last?.content)
    ? last.content.map((block) => (block.type === "text" ? block.text : "")).join("")
    : "";
}

/** The progress entry of the parent's `task` card. */
function progress(state: ThreadState | undefined): Record<string, unknown> | undefined {
  const card = state?.tools.find((run) => run.tool_call_id === "call_spawn");
  const details = isObject(card?.partial_result) ? card.partial_result.details : undefined;
  const entries = isObject(details) && Array.isArray(details.progress) ? details.progress : [];
  const [entry] = entries;
  return isObject(entry) ? entry : undefined;
}

/**
 * Runs `spawn spender` (a budget of 2) on a workspace whose init file is `init`, and answers what its parent read and
 * the wrap-up notices its child got.
 */
async function spender(init?: string): Promise<{ said: string; notices: string[]; card: unknown }> {
  const { user, parentId } = await parentRunning("spawn spender", init);
  await until(user, "the parent to read the result", (model) =>
    lastReply(model.thread(parentId)?.state).startsWith("parent saw:"),
  );
  const child = [...user.model.index.threads.values()].find((thread) => thread.parentThreadId === parentId)?.id ?? "";
  user.subscribe(threadTopic(child));
  await until(user, "the child's transcript", (model) => (model.thread(child)?.state.transcript.length ?? 0) > 0);
  const notices = (user.model.thread(child)?.state.transcript ?? []).flatMap(({ message }) => {
    const text = message.role === "user" ? JSON.stringify(message.content) : "";
    return text.includes("Wrap up now")
      ? [/You have made \d+ model requests; your budget is \d+\./.exec(text)?.[0] ?? text]
      : [];
  });
  return {
    said: lastReply(user.model.thread(parentId)?.state),
    notices,
    card: progress(user.model.thread(parentId)?.state),
  };
}

// spec: AGT-467
test("a child past its budget is told once to wrap up, then stopped; its result says so", async () => {
  const { said, notices, card } = await spender();
  expect(said).toContain("Subagent `Spender`");
  expect(said).toContain("was stopped after");
  expect(said).toContain("(stopped after 3 model requests: its budget was 2)");
  expect(card).toMatchObject({ budget: 2, requests: 3, status: "aborted" });
  expect(notices).toEqual(["You have made 2 model requests; your budget is 2."]);
});

// spec: AGT-467
// spec: DMN-1209
test("agents.subagents sets the shares of the budget at which a child is told to wrap up and stopped", async () => {
  const { said, notices } = await spender(
    "export default (ctx) => { ctx.settings({ agents: { subagents: { budgetNoticePercent: 50, budgetStopPercent: 100 } } }); };",
  );
  expect(said).toContain("(stopped after 2 model requests: its budget was 2)");
  expect(notices).toEqual(["You have made 1 model requests; your budget is 2."]);
});

// spec: AGT-529
test.each(["off", "minimal", "low", "medium", "high", "xhigh", "max"])(
  "a child's effort %s is used on its first request and shown on the card",
  async (effort) => {
    const { user, parentId } = await parentRunning(
      `spawn thinker ${effort}`,
      undefined,
      effort === "off" ? "low" : "off",
    );
    await until(user, "the parent to read the result or refusal", (model) =>
      /^(parent saw:|refused:)/.test(lastReply(model.thread(parentId)?.state)),
    );
    expect(lastReply(user.model.thread(parentId)?.state)).toContain(`thought at ${effort}`);
    expect(progress(user.model.thread(parentId)?.state)).toMatchObject({ effort, status: "completed" });
  },
);

// spec: AGT-529
test("the child clamps unsupported effort but the card shows the requested level", async () => {
  const { user, parentId } = await parentRunning("spawn thinker max", undefined, "low", LIMITED_MODEL);
  await until(user, "the parent to read the result or refusal", (model) =>
    /^(parent saw:|refused:)/.test(lastReply(model.thread(parentId)?.state)),
  );
  expect(lastReply(user.model.thread(parentId)?.state)).toContain("thought at xhigh");
  expect(progress(user.model.thread(parentId)?.state)).toMatchObject({ effort: "max", status: "completed" });
});

// spec: AGT-422
test("a child given a model but no effort keeps its parent's thinking level", async () => {
  const { user, parentId } = await parentRunning("spawn modelled", undefined, "high");
  await until(user, "the parent to read the result", (model) =>
    lastReply(model.thread(parentId)?.state).startsWith("parent saw:"),
  );
  expect(lastReply(user.model.thread(parentId)?.state)).toContain("thought at high");
});

// spec: DMN-1362
test("a child of a parent without a stored choice takes the workspace's agents.thinkingLevel", async () => {
  const { test } = await started({
    threadHost: new URL("../../src/hosts/thread.ts", import.meta.url),
    workspaceHost: new URL("../../src/hosts/workspace.ts", import.meta.url),
    model: MODEL,
    timing: { deadlineMs: 10_000, heartbeatMs: 1_000, maxRestarts: 0, restartWindowMs: 60_000 },
  });
  const user = connect(test);
  user.subscribe(INDEX_TOPIC);
  const [workspace] = (await user.call("workspaces.list", {})).workspaces;
  if (workspace === undefined) throw new Error("no workspace");
  // Created before the setting: the parent stores no choice of its own.
  const parent = await user.call("threads.create", { workspace: { id: workspace.id } });
  const folder = test.workspaces[0] ?? "";
  mkdirSync(join(folder, ".omfp"), { recursive: true });
  writeFileSync(
    join(folder, ".omfp", "init.ts"),
    `export default (ctx) => { ctx.settings({ agents: { thinkingLevel: "low" } }); };`,
  );
  await user.call("workspaces.reload_init", { workspaceId: workspace.id });
  user.subscribe(threadTopic(parent.id));
  await user.call("thread.prompt", { threadId: parent.id, text: "spawn plain" });
  await until(user, "the parent to read the result", (model) =>
    lastReply(model.thread(parent.id)?.state).startsWith("parent saw:"),
  );
  expect(lastReply(user.model.thread(parent.id)?.state)).toContain("thought at low");
});
