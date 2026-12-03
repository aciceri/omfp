// Subagents in a real thread host (a supervised worker running pi on a scripted model, `faux-subagents.ts`): the test
// is the kernel side, answering `omfp_eval` (a gate the `block` subagent waits on) and folding the host's events with
// the `@omfp/core` reducer.

import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isObject, type JsonObject, replay, type ThreadEvent, type ThreadState } from "@omfp/core";
import {
  type EvalResult,
  type KernelCall,
  KernelMethodsForThreads,
  type ThreadInit,
  ThreadMethods,
  ThreadNotices,
  type ThreadReady,
} from "../../src/contracts.ts";
import {
  type AgentContext,
  AgentMethods,
  type InteractionAnswer,
  ThreadHostMethods,
} from "../../src/features/agents/contract.ts";
import { type ApprovalDecision, DECIDE_METHOD } from "../../src/features/approvals.ts";
import {
  SubagentHostMethods,
  SubagentKernelMethods,
  type UserAgentsDir,
} from "../../src/pi/features/subagents/contract.ts";
import { Host } from "../../src/supervisor.ts";
import { PiSandbox } from "../thread/support.ts";

const SCRIPT = fileURLToPath(new URL("./faux-subagents.ts", import.meta.url));
/** A guard against a hung host: the test fails after it, it never waits for it. */
const GUARD_MS = 4_000;

let sandbox: PiSandbox;
const hosts: Host[] = [];

/** The thread's approval mode the test kernel answers (`approvals.decide`). */
let approvalMode: ApprovalDecision["mode"] = "yolo";

beforeEach(() => {
  approvalMode = "yolo";
  sandbox = new PiSandbox();
});

afterEach(() => {
  for (const host of hosts.splice(0)) host.stop();
  sandbox.dispose();
});
// Real thread hosts: a start (pi imported in a worker) and a turn with subagents each, two starts in the resume test;
// together past bun's 5 s on a slow runner. Every wait keeps its own guard (`GUARD_MS`).
setDefaultTimeout(20_000);

/** A thread host whose events are collected. */
interface TestThread {
  host: Host;
  events: ThreadEvent[];
  ready: Promise<ThreadReady>;
  /** Resolves with the reduced state once `check` holds for it. */
  until(what: string, check: (state: ThreadState, events: ThreadEvent[]) => boolean): Promise<ThreadState>;
  /** Resolves when the `block` subagent's eval reached the kernel. */
  evalStarted: Promise<void>;
  /** Answers that eval. */
  gate: { resolve(result: EvalResult): void };
}

function thread(init: ThreadInit): TestThread {
  const events: ThreadEvent[] = [];
  const watchers = new Set<() => void>();
  const ready = Promise.withResolvers<ThreadReady>();
  const evalStarted = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<EvalResult>();
  const host = new Host(
    {
      name: "thread/test",
      entry: new URL("../../src/hosts/thread.ts", import.meta.url),
      init,
      deadlineMs: 10_000,
      heartbeatMs: 1_000,
      maxRestarts: 0,
      restartWindowMs: 60_000,
    },
    {
      attach(endpoint) {
        endpoint.handle(KernelMethodsForThreads.call, (params) => kernelCall(params as KernelCall));
        endpoint.handle(KernelMethodsForThreads.eval, () => {
          evalStarted.resolve();
          return gate.promise;
        });
        endpoint.onNotice(ThreadNotices.event, (payload) => {
          events.push(payload as ThreadEvent);
          for (const watch of watchers) watch();
        });
      },
      started: (value) => ready.resolve(value as ThreadReady),
    },
  );
  hosts.push(host);
  const until: TestThread["until"] = (what, check) => {
    const { promise, resolve, reject } = Promise.withResolvers<ThreadState>();
    const watch = () => {
      const state = replay(events);
      if (!check(state, events)) return;
      watchers.delete(watch);
      clearTimeout(guard);
      resolve(state);
    };
    // A guard that fails a hung test; nothing waits for it to fire.
    const guard = setTimeout(() => {
      watchers.delete(watch);
      reject(new Error(`timed out waiting for ${what}: ${JSON.stringify(assistantTexts(replay(events)))}`));
    }, GUARD_MS);
    watchers.add(watch);
    watch();
    return promise;
  };
  return { host, events, ready: ready.promise, until, evalStarted: evalStarted.promise, gate };
}

/** The test kernel's answers to the protocol methods a thread host calls. */
function kernelCall({ method }: KernelCall): unknown {
  switch (method) {
    case SubagentKernelMethods.userDir:
      return { dir: join(sandbox.root, "config", "agents") } satisfies UserAgentsDir;
    case AgentMethods.context:
      return {
        threadId: "thread-1",
        workspace: { id: "workspace-1", name: "w", path: sandbox.root },
        agentsDirs: [],
        agentsFiles: [],
      } satisfies AgentContext;
    case DECIDE_METHOD:
      return { mode: approvalMode, decision: "allow" } satisfies ApprovalDecision;
    default:
      // Nothing stored (the thread's model choice, …).
      return null;
  }
}

/** The message `call` fails with; `""` when it succeeds. */
function failure(call: Promise<unknown>): Promise<string> {
  return call.then(
    () => "",
    (error: unknown) => (error instanceof Error ? error.message : String(error)),
  );
}

function assistantTexts(state: ThreadState): string[] {
  return state.transcript.flatMap(({ message }) => {
    if (message.role !== "assistant" || !Array.isArray(message.content)) return [];
    const text = message.content.map((block) => ("text" in block && typeof block.text === "string" ? block.text : ""));
    return [text.join("")];
  });
}

/** Once the thread settled with an assistant answer starting with `prefix`: that answer. */
async function answer(t: TestThread, prefix: string): Promise<{ state: ThreadState; text: string }> {
  const state = await t.until(`an answer starting with "${prefix}"`, (state) => {
    return state.settled && assistantTexts(state).some((text) => text.startsWith(prefix));
  });
  const text = assistantTexts(state).find((candidate) => candidate.startsWith(prefix)) ?? "";
  return { state, text };
}

function lifecycles(events: ThreadEvent[]) {
  return events.flatMap((event) =>
    event.kind === "subagent_lifecycle" ? [{ id: event.payload.id, status: event.payload.status }] : [],
  );
}

async function start(prompt: string, maxDepth?: number) {
  const init = sandbox.init(SCRIPT);
  const t = thread(maxDepth === undefined ? init : { ...init, maxDepth });
  await t.host.start();
  await t.host.call(ThreadMethods.prompt, { text: prompt });
  return t;
}

// spec: AGT-380
// spec: AGT-381
// spec: AGT-382
// spec: PRT-390
// spec: PRT-391
// spec: AGT-410
test("a task call starts two subagents in parallel; both finish and wake their parent with their results", async () => {
  const t = await start("spawn two");
  const { state, text } = await answer(t, "parent saw 2");
  expect(text).toContain("Subagent `Alpha` (task) completed");
  // A `task` subagent inherits the thread's tools, pi's search tools included.
  expect(text).toContain("alpha (shared context: true; search tools: true)");
  expect(text).toContain("Subagent `scout-2` (scout) completed");
  expect(text).toContain("beta tools find,grep,ls,read");
  // The task call answered at once, before either subagent ended.
  expect(assistantTexts(state)).toContain("spawned");

  expect(lifecycles(t.events)).toEqual(
    expect.arrayContaining([
      { id: "Alpha", status: "started" },
      { id: "scout-2", status: "started" },
      { id: "Alpha", status: "completed" },
      { id: "scout-2", status: "completed" },
    ]),
  );
  expect(lifecycles(t.events)).toHaveLength(4);
  const alpha = state.subagents.Alpha;
  expect(alpha?.lifecycle).toMatchObject({
    agent: "task",
    agentSource: "bundled",
    status: "completed",
    parentToolCallId: "call_spawn",
  });
  expect(alpha?.progress?.progress).toMatchObject({ id: "Alpha", status: "completed", resolvedModel: "faux/faux-1" });
  expect(Number(alpha?.progress?.progress.tokens)).toBeGreaterThan(0);
  expect(state.subagents["scout-2"]?.lifecycle?.agent).toBe("scout");

  // The task card: progress and results keyed by the item's name, else its position.
  const card = state.tools.find((run) => run.tool_call_id === "call_spawn");
  const details = isObject(card?.partial_result) ? (card.partial_result.details as JsonObject) : {};
  expect(details.async).toEqual({ state: "completed", jobId: "call_spawn", type: "task" });
  const results = Array.isArray(details.results) ? details.results : [];
  expect(results.map((entry) => (isObject(entry) ? [entry.id, entry.status] : []))).toEqual([
    ["Alpha", "completed"],
    ["2", "completed"],
  ]);
});

// spec: DMN-1040
test("subagents keep their session files under the thread's, and the thread resumes its own session", async () => {
  const init = sandbox.init(SCRIPT);
  const first = thread(init);
  await first.host.start();
  const ready = await first.ready;
  await first.host.call(ThreadMethods.prompt, { text: "spawn two" });
  await answer(first, "parent saw 2");
  const alphaDir = join(init.sessionDir, "subagents", "Alpha");
  expect(readdirSync(alphaDir).filter((name) => name.endsWith(".jsonl"))).toHaveLength(1);
  expect(existsSync(join(init.sessionDir, "subagents", "scout-2"))).toBe(true);
  first.host.stop();

  const second = thread(init);
  await second.host.start();
  expect(await second.ready).toEqual({ ...ready, resumed: true });
});

// spec: AGT-384
test("a subagent starts its own, which cannot go deeper; it ends only after their result reached it", async () => {
  const t = await start("spawn deeper");
  const { text } = await answer(t, "parent saw 1");
  expect(text).toContain("Subagent `Middle` (task) completed");
  expect(text).toContain("middle got: Subagent `Middle.Leaf` (task) completed");
  expect(text).toContain("leaf has task: false");
  expect(lifecycles(t.events).filter((entry) => entry.status !== "started")).toEqual([
    { id: "Middle.Leaf", status: "completed" },
    { id: "Middle", status: "completed" },
  ]);
  const leaf = t.events.find((event) => event.kind === "subagent_lifecycle" && event.payload.id === "Middle.Leaf");
  expect(leaf?.kind === "subagent_lifecycle" ? leaf.payload.parentToolCallId : undefined).toBe("call_middle");
});

// spec: AGT-411
test("with agents.maxDepth 1 the thread starts subagents, which cannot start their own", async () => {
  const t = await start("spawn probe", 1);
  const { text } = await answer(t, "parent saw 1");
  expect(text).toContain("probe has task: false");
});

// spec: AGT-411
test("with agents.maxDepth 3 a subagent's subagent starts a third level, which cannot go deeper", async () => {
  const t = await start("spawn three levels", 3);
  const { text } = await answer(t, "parent saw 1");
  expect(text).toContain("Subagent `Top` (task) completed");
  expect(text).toContain("Subagent `Top.Middle.Leaf` (task) completed");
  expect(text).toContain("leaf has task: false");
  expect(lifecycles(t.events).filter((entry) => entry.status !== "started")).toEqual([
    { id: "Top.Middle.Leaf", status: "completed" },
    { id: "Top.Middle", status: "completed" },
    { id: "Top", status: "completed" },
  ]);
});

// spec: AGT-386
// spec: PRT-394
test("a running subagent can be steered; steering an unknown or ended one is not_found", async () => {
  const t = await start("spawn blocked");
  await t.evalStarted;
  const listed = (await t.host.call(SubagentHostMethods.list, null)) as { subagents: JsonObject[] };
  expect(listed.subagents.map((entry) => [entry.id, entry.status])).toEqual([["Blocked", "running"]]);
  expect(await failure(t.host.call(SubagentHostMethods.steer, { subagentId: "Nobody", text: "hi" }))).toContain(
    "no subagent `Nobody` is running",
  );
  await t.host.call(SubagentHostMethods.steer, { subagentId: "Blocked", text: "go left" });
  t.gate.resolve({ output: "opened" });
  const { text } = await answer(t, "parent saw 1");
  expect(text).toContain("unblocked; steered: go left");
  expect(await failure(t.host.call(SubagentHostMethods.steer, { subagentId: "Blocked", text: "late" }))).toContain(
    "no subagent `Blocked` is running",
  );
});

// spec: AGT-386
test("cancelling a running subagent aborts it and tells its parent", async () => {
  const t = await start("spawn blocked");
  await t.evalStarted;
  const cancelled = t.host.call(SubagentHostMethods.cancel, { subagentId: "Blocked" });
  t.gate.resolve({ output: "opened" });
  await cancelled;
  const { state, text } = await answer(t, "parent saw 1");
  expect(text).toContain("Subagent `Blocked` (task) was cancelled");
  expect(state.subagents.Blocked?.lifecycle?.status).toBe("aborted");
  expect(lifecycles(t.events)).toEqual([
    { id: "Blocked", status: "started" },
    { id: "Blocked", status: "aborted" },
  ]);
});

// spec: AGT-383
test("task_wait returns the next result, which is then not delivered again", async () => {
  const t = await start("wait for blocked");
  await t.until("task_wait to run", (_state, events) =>
    events.some(
      (event) =>
        event.kind === "pi" && event.event.type === "tool_execution_start" && event.event.toolName === "task_wait",
    ),
  );
  t.gate.resolve({ output: "opened" });
  const { state, text } = await answer(t, "waited:");
  expect(text).toContain("Subagent `Blocked` (task) completed");
  expect(text).toContain("unblocked; steered: no");
  expect(assistantTexts(state).filter((reply) => reply.startsWith("parent saw"))).toEqual([]);
});

// spec: AGT-383
test("a result that ended during the run goes to the run's task_wait, and never again as a message", async () => {
  const t = await start("wait after end");
  await t.evalStarted;
  await t.until("Quick to end", (state) => state.subagents.Quick?.lifecycle?.status === "completed");
  t.gate.resolve({ output: "opened" });
  const { text } = await answer(t, "waited:");
  expect(text).toContain("Subagent `Quick` (task) completed");
  // One more round trip with the host: a follow-up held back wrongly would have started a turn by now.
  await t.host.call(SubagentHostMethods.list, null);
  const state = replay(t.events);
  expect(state.transcript.filter(({ message }) => message.role === "custom")).toEqual([]);
  expect(assistantTexts(state).filter((reply) => reply.startsWith("parent saw"))).toEqual([]);
});

// spec: AGT-385
test("agent kinds come from the workspace and the user's directory, in Claude Code's format", async () => {
  const projectAgents = join(sandbox.root, ".omfp", "agents");
  mkdirSync(projectAgents, { recursive: true });
  writeFileSync(
    join(projectAgents, "poet.md"),
    "---\nname: poet\ndescription: Writes poems.\ntools: Read, Glob\nmodel: inherit\n---\n\nYou are POET-MARKER.\n",
  );
  const userAgents = join(sandbox.root, "config", "agents");
  mkdirSync(userAgents, { recursive: true });
  writeFileSync(join(userAgents, "critic.md"), "---\nname: critic\ndescription: Criticizes.\n---\n\nBe harsh.\n");
  writeFileSync(join(userAgents, "broken.md"), "no frontmatter at all\n");
  const t = await start("spawn poet");
  const { state, text } = await answer(t, "parent saw 1");
  expect(text).toContain("poem: marker true tools find,read");
  const poet = Object.values(state.subagents)[0]?.lifecycle;
  expect(poet).toMatchObject({ agent: "poet", agentSource: "project", status: "completed" });
});

// spec: AGT-380
test("a task call naming an unknown agent kind starts nothing and says which kinds exist", async () => {
  const t = await start("spawn ghost");
  const { state, text } = await answer(t, "refused:");
  expect(text).toContain("unknown agent kind `ghost`; available: task, scout, reviewer");
  expect(state.subagents).toEqual({});
});

// spec: AGT-391
test("a subagent's tool calls go through the thread's approvals: the question reaches the thread, a deny blocks", async () => {
  approvalMode = "always-ask";
  const t = await start("spawn shell");
  const state = await t.until("the subagent's question", (state) => state.interactions.length > 0);
  const [question] = state.interactions;
  if (question === undefined) throw new Error("no question");
  expect(question).toMatchObject({ method: "confirm", title: "Allow this tool call?" });
  await t.host.call(ThreadHostMethods.respond, {
    interactionId: question.id,
    response: { confirmed: false },
    resolution: { by: "client", client: "test" },
  } satisfies InteractionAnswer);
  const { text } = await answer(t, "parent saw 1");
  expect(text).toContain("bash said: Denied: the user did not allow this tool call.");
});

// spec: AGT-394
test("a subagent cannot draw a card: nobody would see or answer it", async () => {
  const t = await start("spawn carder");
  const { text } = await answer(t, "parent saw 1");
  expect(text).toContain("card said: omfp_card is not available to subagents");
});

// spec: AGT-380
test("a restarted host gives new subagents ids no earlier subagent of the thread had", async () => {
  const init = sandbox.init(SCRIPT);
  const first = thread(init);
  await first.host.start();
  await first.host.call(ThreadMethods.prompt, { text: "spawn two" });
  await answer(first, "parent saw 2");
  first.host.stop();
  // A new session of the thread (the scripted model keys on a session's first prompt); its subagents stay.
  for (const name of readdirSync(init.sessionDir)) {
    if (name.endsWith(".jsonl")) rmSync(join(init.sessionDir, name));
  }

  const second = thread(init);
  await second.host.start();
  await second.host.call(ThreadMethods.prompt, { text: "spawn two" });
  await second.until(
    "both new subagents to end",
    (_state, events) => lifecycles(events).filter((e) => e.status === "completed").length === 2,
  );
  expect(
    lifecycles(second.events)
      .filter((entry) => entry.status === "started")
      .map((entry) => entry.id),
  ).toEqual(["Alpha-2", "scout-2-2"]);
  // The earlier subagents keep their own transcripts.
  for (const id of ["Alpha", "scout-2", "Alpha-2", "scout-2-2"]) {
    expect(readdirSync(join(init.sessionDir, "subagents", id)).filter((name) => name.endsWith(".jsonl"))).toHaveLength(
      1,
    );
  }
});
