/** Managed turns across live workers, windows and restarts (PRT-641, AGT-535, DMN-1742, DMN-1749). */
import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Commit, SwarmPlan, swarmSpend, swarmStatus, threadTopic } from "@omfp/protocol";
import { lastAssistantText } from "../../src/features/agents/wait.ts";
import { git, initialize, repository } from "../swarm/repository.ts";
import { configured, waitFor } from "./profiles.ts";
import { client, RawSocket, removeDir, until } from "./support.ts";

type Client = ReturnType<typeof client>;
async function planFor(c: Client, slots = 2) {
  const [workspace] = (await c.call("workspaces.list", {})).workspaces;
  if (!workspace) throw new Error("The swarm test needs a workspace.");
  const workspaceId = workspace.id;
  const { profiles } = await c.call("harnesses.list", { workspaceId });
  return SwarmPlan({
    version: 1,
    requestId: "start-one",
    workspaceId,
    access: "full",
    slots,
    depth: 2,
    retries: 1,
    pool: profiles.map((p) => ({ name: p.identity.id, offer: p.offer })),
    tasks: [
      { id: "lead", goal: "report", on: "Home" },
      { id: "queue", goal: "fix queue", parent: "lead", on: "Work" },
      { id: "panel", goal: "fix panel", parent: "lead" },
      { id: "queue-check", goal: "check queue", parent: "queue", on: "Home" },
      { id: "panel-check", goal: "check panel", parent: "panel", on: "Work" },
    ],
  });
}
// spec: PRT-641, DMN-1742, DMN-1786, AGT-535
test.each([1, 2])(
  "a %d-slot coordinator, writers and reviewers keep native threads with Pi absent",
  async (slots) => {
    const f = configured();
    let t = await f.launch();
    let c = client(t.daemon);
    try {
      const plan = await planFor(c, slots);
      const started = await c.call("swarms.start", plan);
      const { runId } = started;
      c.close();
      c = client(t.daemon);
      const result = await waitFor(c, runId, (v) => swarmStatus(v) === "done");
      expect(result.jobs.map((j) => j.attempt)).toEqual([2, 2, 2, 1, 1]);
      expect(result.jobs.map((j) => j.seen)).toEqual([2, 1, 1, 0, 0]);
      expect(result.jobs[0]?.step).toMatchObject({ kind: "done", at: { member: "Home" } });
      const threads = (await c.call("threads.list", {})).threads;
      expect(threads).toHaveLength(5);
      for (const job of result.jobs) {
        const assigned = threads.find((t) => t.id === job.step.at?.threadId);
        expect(assigned?.harness?.id).toBe(job.step.at?.member);
        expect(assigned?.swarmId).toBe(runId);
        expect(assigned?.process.state).toBe("stopped");
        if (job.task.parent)
          expect(assigned?.parentThreadId).toBe(
            result.jobs.find((j) => j.task.id === job.task.parent)?.step.at?.threadId,
          );
      }
      expect(await c.call("swarms.list", { workspaceId: plan.workspaceId })).toEqual({
        runs: [{ runId, coordinator: "lead", status: "done" }],
      });
      c.close();
      await t.stop();
      t = await f.launch();
      c = client(t.daemon);
      expect(await c.call("swarms.start", plan)).toEqual(result);
      expect((await c.call("threads.list", {})).threads).toHaveLength(5);
      const coordinator = result.jobs[0]?.step.at;
      if (!coordinator) throw new Error("The finished run lost its coordinator.");
      await expect(c.call("thread.prompt", { threadId: coordinator.threadId, text: "external" })).rejects.toThrow(
        /swarm/,
      );
      c.subscribe(threadTopic(coordinator.threadId));
      await until(
        c,
        "the coordinator's transcript",
        (m) => m.thread(coordinator.threadId)?.state.transcript.length === 8,
      );
      const transcript = c.model.thread(coordinator.threadId)?.state.transcript;
      const calls = transcript?.flatMap(({ message }) => (message.role === "toolResult" ? [message.toolCallId] : []));
      expect(calls).toHaveLength(2);
      expect(new Set(calls).size).toBe(2);
      const turns = JSON.stringify(transcript);
      expect(turns).toContain("queue");
      expect(turns).toContain("panel");
      expect(turns).not.toContain(t.dir);
    } finally {
      c.close();
      await t.stop();
      removeDir(t);
    }
  },
  30000,
);

// spec: PRT-641, DMN-1742
test("a raw client cannot widen a run, spend another workspace's offer, or dispatch a disabled account", async () => {
  const f = configured();
  const t = await f.launch();
  const c = client(t.daemon);
  const raw = await RawSocket.ready(t.daemon);
  try {
    const plan = await planFor(c);
    const other = (await c.call("workspaces.list", {})).workspaces[1];
    if (!other) throw new Error("The cross-workspace check needs a second workspace.");
    for (const request of [
      { ...plan, access: undefined },
      { ...plan, access: "supervised" },
      { ...plan, workspaceId: other.id },
      { ...plan, command: ["bad"] },
      { ...plan, depth: 3 },
      { ...plan, pool: [] },
    ]) {
      expect(await raw.request("swarms.start", request)).toMatchObject({ ok: false });
    }
    f.write([]);
    await expect(c.call("swarms.start", plan)).rejects.toThrow(/profile/);
    expect((await c.call("threads.list", {})).threads).toHaveLength(0);
    expect(await c.call("swarms.list", { workspaceId: plan.workspaceId })).toEqual({ runs: [] });
  } finally {
    raw.close();
    c.close();
    await t.stop();
    removeDir(t);
  }
});

// spec: PRT-641, DMN-1742, AGT-533, AGT-535
test("stop a live native coordinator and its pending descendants, then reopen the receipt without starting any", async () => {
  const f = configured();
  let t = await f.launch();
  let c = client(t.daemon);
  try {
    const plan = await planFor(c);
    const started = await c.call("swarms.start", {
      ...plan,
      tasks: plan.tasks.map((task) => (task.id === "lead" ? { ...task, goal: "hang" } : task)),
    });
    const { runId } = started;
    const active = await waitFor(c, runId, (v) => v.jobs[0]?.step.kind === "working");
    const threadId = active.jobs[0]?.step.at?.threadId;
    if (!threadId) throw new Error("The coordinator lost its thread.");
    c.subscribe(threadTopic(threadId));
    await until(c, "the first accepted message", (m) => m.thread(threadId)?.state.transcript.length === 1);
    await expect(c.call("thread.prompt", { threadId, text: "cross-run" })).rejects.toThrow(/swarm/);
    await expect(c.call("threads.update", { threadId, approvalMode: "write" })).rejects.toThrow(/swarm/);
    for (const method of [
      "thread.stop",
      "thread.restart",
      "thread.abort",
      "threads.archive",
      "threads.delete",
    ] as const) {
      await expect(c.call(method, { threadId })).rejects.toThrow(/swarm/);
    }
    expect((await c.call("swarms.get", { runId })).jobs[0]?.step.kind).toBe("working");
    const stopping = await c.call("swarms.control", { runId, action: "stop" });
    expect(swarmStatus(stopping)).toBe("stopping");
    const end = await waitFor(c, runId, (v) => swarmStatus(v) === "stopped");
    expect(end.jobs.map((j) => j.attempt)).toEqual([1, 0, 0, 0, 0]);
    c.close();
    await t.stop();
    t = await f.launch();
    c = client(t.daemon);
    expect(await c.call("swarms.get", { runId })).toEqual(end);
    expect((await c.call("threads.list", {})).threads).toHaveLength(1);
    // Inspecting a stopped native conversation needs no profile, resumption or slot.
    f.write([]);
    expect(await c.call("thread.state", { threadId })).toMatchObject({ process: { state: "stopped" } });
    await c.call("threads.archive", { threadId });
    await c.call("threads.delete", { threadId });
    expect(await c.call("swarms.get", { runId })).toEqual(end);
  } finally {
    c.close();
    await t.stop();
    removeDir(t);
  }
}, 20000);

// spec: AGT-536, DMN-1743, DMN-1786
test("one slot carries a Codex coordinator, Claude and Pi writers and two dynamically requested reviewers", async () => {
  const f = configured();
  f.write([
    { ...f.claude, tools: "omfp" },
    { ...f.codex, tools: "omfp" },
  ]);
  const t = await f.launch(true);
  const c = client(t.daemon);
  try {
    const plan = await planFor(c, 1);
    const { runId } = await c.call("swarms.start", {
      ...plan,
      pool: [...plan.pool, { name: "pi", offer: "pi" }],
      tasks: [{ id: "lead", goal: "tool:delegate", on: "Home" }],
    });
    const result = await waitFor(c, runId, (v) => swarmStatus(v) !== "running");
    expect(result.jobs.map((j) => j.task.id)).toEqual(["lead", "writer", "panel", "writer-review", "panel-review"]);
    expect(result.jobs.map((j) => j.attempt)).toEqual([2, 2, 2, 1, 1]);
    expect(swarmStatus(result)).toBe("done");
    expect(result.jobs[0]?.step).toMatchObject({ kind: "done", text: expect.stringContaining("reviewed and ready") });
    expect(result.jobs[2]?.step).toMatchObject({ kind: "done", at: { member: "pi" } });
    expect(result.jobs[4]?.task.parent).toBe("panel");
    const { threads } = await c.call("threads.list", {});
    expect(threads).toHaveLength(5);
    expect(threads.filter((t) => t.process.state !== "stopped")).toHaveLength(0);
  } finally {
    c.close();
    await t.stop();
    removeDir(t);
  }
}, 30000);

// spec: DMN-1782, PRT-647
test.each([
  ["managed", "unavailable"],
  ["personal", "grant"],
] as const)("a %s startup refusal never spends a turn or switches accounts", async (model, reason) => {
  const f = configured();
  f.write([{ ...f.claude, model }, f.codex]);
  const t = await f.launch();
  const c = client(t.daemon);
  try {
    const plan = await planFor(c, 1);
    const { runId } = await c.call("swarms.start", {
      ...plan,
      budget: { unit: "turns", limit: 1 },
      tasks: [{ id: "lead", goal: "do not send", on: "Work" }],
    });
    const view = await waitFor(c, runId, (v) => swarmStatus(v) !== "running");
    expect(view.jobs[0]).toMatchObject({
      attempt: 1,
      refusals: 1,
      step: { kind: "blocked", reason, at: { member: "Work" } },
    });
    expect(swarmSpend(view)).toBe(0);
    expect((await c.call("threads.list", {})).threads).toHaveLength(1);
  } finally {
    c.close();
    await t.stop();
    removeDir(t);
  }
});

// spec: DMN-1776, AGT-547
test("a native tool without a final agent answer cannot complete its assigned task", async () => {
  const f = configured();
  const t = await f.launch();
  const c = client(t.daemon);
  try {
    const plan = await planFor(c, 1);
    const { runId } = await c.call("swarms.start", {
      ...plan,
      tasks: [{ id: "owner", goal: "incomplete-tool", on: "Home" }],
    });
    const run = await waitFor(c, runId, (v) => ["uncertain", "done"].includes(swarmStatus(v)));
    expect(swarmStatus(run)).toBe("uncertain");
    const thread = run.jobs[0]?.step.at?.threadId;
    if (!thread) throw new Error("Missing the native thread under inspection.");
    c.subscribe(threadTopic(thread));
    await until(c, "a terminal tool status", (m) => m.thread(thread)?.state.transcript.length === 3);
    const state = c.model.thread(thread)?.state;
    expect(state?.transcript.at(-1)?.message).toMatchObject({ role: "toolResult", isError: true });
    expect(state?.tools[0]?.status).toBe("failed");
    expect(JSON.stringify(state?.transcript)).not.toContain("pwd");
    expect((await c.call("threads.list", {})).threads).toHaveLength(1);
  } finally {
    c.close();
    await t.stop();
    removeDir(t);
  }
}, 20000);

// spec: PRT-647, AGT-542, DMN-1786
test("a shared turn allowance survives a restart and an explicit increase finishes exactly the remaining work", async () => {
  const f = configured();
  let t = await f.launch();
  let c = client(t.daemon);
  try {
    const plan = SwarmPlan({ ...(await planFor(c)), budget: { unit: "turns", limit: 3 } });
    const { runId } = await c.call("swarms.start", plan);
    const paused = await waitFor(
      c,
      runId,
      (v) => v.jobs.filter((j) => j.step.kind === "blocked" && j.step.reason === "budget").length === 2,
    );
    expect(swarmSpend(paused)).toBe(3);
    const { threads } = await c.call("threads.list", {});
    expect(threads.map((t) => t.process.state)).toEqual(["stopped", "stopped", "stopped"]);
    c.close();
    await t.stop();
    t = await f.launch();
    c = client(t.daemon);
    expect(await c.call("swarms.start", plan)).toEqual(paused);
    expect(await c.call("swarms.control", { runId, action: "resume" })).toEqual(paused);
    await expect(c.call("swarms.start", { ...plan, budget: { unit: "turns", limit: 8 } })).rejects.toThrow();
    const extension = { runId, action: "extend", revision: paused.revision, limit: 8 } as const;
    const raised = await c.call("swarms.control", extension);
    expect(raised.budget).toEqual({ unit: "turns", limit: 8 });
    await expect(c.call("swarms.control", extension)).rejects.toThrow(/changed/);
    const done = await waitFor(c, runId, (v) => swarmStatus(v) === "done");
    expect(swarmSpend(done)).toBe(8);
    expect(done.jobs.map((job) => job.attempt)).toEqual([2, 2, 2, 1, 1]);
  } finally {
    c.close();
    await t.stop();
    removeDir(t);
  }
}, 30000);

// spec: DMN-1750
test("ordinary Pi jobs occupy the named node before a managed CLI gets a slot", async () => {
  const f = configured();
  const t = await f.launch(true);
  const c = client(t.daemon);
  const gate = join(t.dir, "alpha", "go-build");
  try {
    writeFileSync(
      join(t.dir, "harnesses.json"),
      JSON.stringify({ version: 1, node: "desk", slots: 1, profiles: [f.claude, f.codex] }),
    );
    const plan = await planFor(c, 1);
    const thread = await c.call("threads.create", {
      workspace: { id: plan.workspaceId },
      prompt: "build in background",
    });
    c.subscribe(threadTopic(thread.id));
    await until(
      c,
      "a settled Pi turn with an active job",
      (m) => {
        const state = m.thread(thread.id)?.state;
        return state?.settled === true && lastAssistantText(state) === "build started";
      },
      12000,
    );
    const { runId } = await c.call("swarms.start", { ...plan, tasks: [{ id: "one", goal: "read", on: "Work" }] });
    const held = await c.call("swarms.control", { runId, action: "pause" });
    expect(held.jobs[0]?.attempt).toBe(0);
    expect(held.jobs[0]?.step.kind).toBe("queued");
    await c.call("swarms.control", { runId, action: "resume" });
    writeFileSync(gate, "");
    const done = await waitFor(c, runId, (v) => swarmStatus(v) === "done");
    expect(done.jobs[0]?.attempt).toBe(1);
  } finally {
    writeFileSync(gate, "");
    c.close();
    await t.stop();
    removeDir(t);
  }
}, 30000);

// spec: AGT-539, DMN-1771
test("a managed Pi turn keeps the slot through its background job and consumes the final reply", async () => {
  const f = configured();
  const t = await f.launch(true);
  const c = client(t.daemon);
  const gate = join(t.dir, "alpha", "go-build");
  try {
    const { runId } = await c.call("swarms.start", {
      ...(await planFor(c, 1)),
      pool: [{ name: "pi", offer: "pi" }],
      tasks: [{ id: "builder", goal: "build in background" }],
    });
    const active = await waitFor(c, runId, (v) => !!v.jobs[0]?.step.at);
    const thread = active.jobs[0]?.step.at?.threadId;
    if (!thread) throw new Error("Missing assigned thread");
    c.subscribe(threadTopic(thread));
    await until(
      c,
      "the first reply while the job runs",
      (m) => {
        const state = m.thread(thread)?.state;
        return state?.settled === true && lastAssistantText(state) === "build started";
      },
      12000,
    );
    expect((await c.call("swarms.get", { runId })).jobs[0]?.step.kind).toBe("working");
    const threadId = thread;
    const methods = (await c.call("threads.list", {})).threads.find((r) => r.id === thread)?.agentMethods;
    expect(methods?.includes("thread.bash")).toBe(false);
    expect(methods?.includes("thread.set_model")).toBe(false);
    const raw = await RawSocket.ready(t.daemon);
    try {
      for (const [method, params] of [
        ["thread.prompt", { text: "!echo outside" }],
        ["thread.bash", { command: "echo outside" }],
        ["thread.steer", { text: "outside" }],
        ["thread.compact", {}],
        ["threads.fork", {}],
        ["threads.archive", { jobs: "kill" }],
        ["threads.delete", { jobs: "keep" }],
      ] as const) {
        expect(await raw.request(method, { threadId, ...params })).toMatchObject({ ok: false });
      }
    } finally {
      raw.close();
    }
    expect((await c.call("threads.list", {})).threads).toHaveLength(1);
    writeFileSync(gate, "");
    const done = await waitFor(c, runId, (v) => swarmStatus(v) === "done");
    const step = done.jobs[0]?.step;
    expect(step?.kind === "done" && step.text).toContain("build ended");
    expect(done.jobs[0]?.attempt).toBe(1);
  } finally {
    writeFileSync(gate, "");
    c.close();
    await t.stop();
    removeDir(t);
  }
}, 30000);

// spec: DMN-1749, PRT-643, AGT-538
test("Git delivery across Pi, Codex and Claude checks both reviews and moves one target", async () => {
  using r = repository();
  const f = configured();
  const t = await f.launch(true);
  const c = client(t.daemon);
  try {
    const cwd = t.workspaces[0];
    if (!cwd) throw new Error("This test needs the first enrolled workspace.");
    initialize(cwd);
    const config = join(t.dir, "integrations.json");
    const write = (suite: string) =>
      writeFileSync(
        config,
        JSON.stringify({ version: 1, targets: [{ ...r.target, name: "team", suite, workspace: cwd }] }),
      );
    write("fast");
    const plan = await planFor(c);
    const params = { workspaceId: plan.workspaceId };
    const [target] = await c.call("swarms.targets", params);
    if (!target) throw new Error("The server did not advertise its target.");
    expect(target.base).toBe(r.base);
    const input = SwarmPlan({
      ...plan,
      target,
      pool: [...plan.pool, { name: "pi", offer: "pi" }],
      tasks: [
        { id: "lead", goal: "report", on: "pi" },
        { id: "queue", goal: "write queue", parent: "lead", on: "Work", role: "writer" },
        { id: "panel", goal: "write panel", parent: "lead", on: "Home", role: "writer" },
        { id: "queue-check", goal: "review queue", parent: "queue", on: "Home", role: "reviewer" },
        { id: "panel-check", goal: "review panel", parent: "panel", on: "Work", role: "reviewer" },
      ],
    });
    write("different");
    await expect(c.call("swarms.start", input)).rejects.toThrow();
    expect((await c.call("threads.list", {})).threads).toHaveLength(0);
    write("fast");
    const { runId } = await c.call("swarms.start", input);
    const settled = await waitFor(c, runId, (v) => swarmStatus(v) !== "running");
    expect(settled.jobs.map((j) => j.step.kind)).toEqual(["done", "done", "done", "done", "done"]);
    expect(settled.jobs[1]?.commit).toBe(settled.jobs[3]?.commit);
    expect(settled.jobs[2]?.commit).toBe(settled.jobs[4]?.commit);
    expect(settled.jobs[1]?.commit).not.toBe(settled.jobs[2]?.commit);
    expect(settled.publication).toEqual({
      kind: "confirmed",
      from: r.base,
      commit: Commit(git(r.target.destination, "rev-parse", "HEAD")),
    });
    expect(swarmStatus(settled)).toBe("done");
    expect(git(r.target.destination, "ls-tree", "--name-only", "HEAD")).toBe("base\npanel\nqueue");
    expect(git(cwd, "worktree", "list", "--porcelain").match(/^branch refs\/heads\/omfp\//gm)).toHaveLength(5);
    expect((await c.call("swarms.start", input)).runId).toBe(runId);
  } finally {
    c.close();
    await t.stop();
    removeDir(t);
  }
}, 45000);

// spec: AGT-549
test.each(["form", "hook"])(
  "a full-access %s question drains only this turn’s jobs before yielding its slot",
  async (via) => {
    const f = configured();
    if (via === "hook") f.hooks();
    const t = await f.launch(true);
    const c = client(t.daemon);
    try {
      const plan = await planFor(c, 1);
      const other = await c.call("threads.create", {
        workspace: { id: plan.workspaceId },
        prompt: "build in background",
      });
      c.subscribe(threadTopic(other.id));
      await until(
        c,
        "the unrelated job to start",
        (m) => {
          const state = m.thread(other.id)?.state;
          return state?.settled === true && lastAssistantText(state) === "build started";
        },
        12000,
      );
      const { runId } = await c.call("swarms.start", {
        ...plan,
        pool: [...plan.pool, { name: "pi", offer: "pi" }],
        tasks: [{ id: "lead", goal: `build then ask via ${via}`, on: "pi" }],
      });
      const blocked = await waitFor(c, runId, (v) => swarmStatus(v) !== "running");
      expect(blocked.jobs[0]?.step).toMatchObject({ kind: "blocked", reason: "question" });
      const { threads } = await c.call("threads.list", {});
      const jobs = (id?: string) => threads.find((t) => t.id === id)?.agentJobs;
      expect(jobs(blocked.jobs[0]?.step.at?.threadId)).toMatchObject([{ name: "build", state: "cancelled" }]);
      expect(jobs(other.id)).toMatchObject([{ name: "build", state: "running" }]);
      const stopped = await c.call("swarms.control", { runId, action: "stop" });
      expect(stopped.jobs[0]?.step.kind).toBe("stopped");
    } finally {
      writeFileSync(join(t.dir, "alpha", "go-build"), "");
      c.close();
      await t.stop();
      removeDir(t);
    }
  },
  30000,
);

// spec: DMN-1744
test("a Pi hook question in an unattended swarm records a blocker and starts no unaccounted child", async () => {
  const f = configured();
  f.hooks();
  const t = await f.launch(true);
  const c = client(t.daemon);
  try {
    const plan = await planFor(c, 1);
    const { runId } = await c.call("swarms.start", {
      ...plan,
      pool: [...plan.pool, { name: "pi", offer: "pi" }],
      tasks: [{ id: "lead", goal: "swarm worker", on: "pi" }],
    });
    const result = await waitFor(c, runId, (v) => swarmStatus(v) !== "running");
    expect(result.jobs.map((j) => j.step)).toEqual([expect.objectContaining({ kind: "blocked", reason: "question" })]);
    expect((await c.call("threads.list", {})).threads).toHaveLength(1);
    await c.call("swarms.control", { runId, action: "stop" });
  } finally {
    c.close();
    await t.stop();
    removeDir(t);
  }
}, 30000);

// spec: DMN-1744, AGT-537
test("an explicit hook question blocks only its child and guidance resumes on the same account", async () => {
  const f = configured();
  f.write([{ ...f.claude, tools: "omfp" }, f.codex]);
  f.hooks();
  const t = await f.launch();
  const c = client(t.daemon);
  try {
    const plan = await planFor(c, 1);
    const { runId } = await c.call("swarms.start", {
      ...plan,
      tasks: [
        { id: "lead", goal: "report", on: "Home" },
        { id: "guarded", goal: "tool:edit", parent: "lead", on: "Work" },
        { id: "independent", goal: "other", parent: "lead", on: "Home" },
      ],
    });
    const result = await waitFor(c, runId, (v) => v.jobs[2]?.step.kind === "done");
    const guarded = result.jobs[1]?.step;
    expect(guarded).toMatchObject({ kind: "blocked", reason: "question", at: { member: "Work" } });
    expect(result.jobs[2]?.step).toMatchObject({ kind: "done", text: "reply other" });
    expect(await c.call("swarms.control", { runId, action: "resume" })).toEqual(result);
    const direction = {
      runId,
      taskId: "guarded",
      revision: result.revision,
      action: "steer",
      text: "Report what is missing without installing code.",
    } as const;
    await c.call("swarms.control", direction);
    await expect(c.call("swarms.control", direction)).rejects.toThrow(/changed/);
    const final = await waitFor(c, runId, (v) => swarmStatus(v) === "done");
    expect(final.jobs[1]?.step).toMatchObject({ kind: "done", at: guarded?.at });
    expect(final.jobs[1]?.attempt).toBe(2);
    expect(final.access).toBe("full");
    expect((await c.call("threads.list", {})).threads).toHaveLength(3);
  } finally {
    c.close();
    await t.stop();
    removeDir(t);
  }
}, 30000);
