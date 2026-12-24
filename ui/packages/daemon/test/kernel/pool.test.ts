/** DMN-1757, PRT-646. Two independent daemons, two different Claude logins. */
import { expect, test } from "bun:test";
import { SwarmPlan, swarmStatus } from "@omfp/protocol";
import { enroll, permitWorker } from "./enrolled.ts";
import { configured, waitFor } from "./profiles.ts";
import { client, removeDir } from "./support.ts";
import { wire } from "./wire.ts";

async function pair() {
  const source = configured(),
    destination = configured();
  source.write([source.claude], "work");
  destination.write(
    [{ ...destination.claude, id: "Home", account: "personal", model: "personal", login: "personal@example.invalid" }],
    "home",
  );
  let home = await destination.launch();
  let work = await source.launch();
  const link = wire(() => home.daemon.port);
  const grant = permitWorker(home, "work", "home", "Home", "personal");
  const outgoing = { ...grant.outgoing(home, work.workspaces[0]), origin: link.origin };
  enroll(work, [outgoing], []);
  let ui = client(work.daemon),
    other = client(home.daemon);
  const close = async () => {
    ui.close();
    other.close();
    await link.close();
    await Promise.all([home.stop(), work.stop()]);
    removeDir(home);
    removeDir(work);
  };
  try {
    const [workspace] = (await ui.call("workspaces.list", {})).workspaces;
    if (!workspace) throw new Error("Missing test project");
    const workspaceId = workspace.id;
    const local = await ui.call("harnesses.list", { workspaceId });
    const remote = await ui.call("swarms.offers", { workspaceId });
    expect(local.profiles.map((p) => p.identity.node)).toEqual(["work"]);
    expect(remote.profiles.map((p) => p.identity.node)).toEqual(["home"]);
    const pool = [...local.profiles, ...remote.profiles].map(({ offer, identity }) => ({ offer, name: identity.id }));
    const plan = SwarmPlan({
      version: 1,
      workspaceId,
      requestId: "share",
      access: "full",
      slots: 2,
      depth: 2,
      retries: 1,
      pool,
      tasks: [
        { id: "owner", goal: "plan" },
        { id: "return", goal: "check", parent: "owner", on: "Work" },
      ],
    });
    return {
      get ui() {
        return ui;
      },
      get other() {
        return other;
      },
      get work() {
        return work;
      },
      get home() {
        return home;
      },
      outgoing,
      plan,
      link,
      async restart() {
        ui.close();
        other.close();
        await Promise.all([home.stop(), work.stop()]);
        home = await destination.launch();
        work = await source.launch();
        ui = client(work.daemon);
        other = client(home.daemon);
      },
      [Symbol.asyncDispose]: close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

// spec: PRT-646, DMN-1757
test("Work is occupied, Home gets the new task, then a Work child reports to the same Home conversation", async () => {
  await using f = await pair();
  const { ui, plan, other } = f;
  const { runId: occupied } = await ui.call("swarms.start", {
    ...plan,
    requestId: "occupy",
    tasks: [{ id: "busy", goal: "wait", on: "Work" }],
  });
  await waitFor(ui, occupied, (v) => v.jobs[0]?.step.kind === "working");
  const { runId } = await ui.call("swarms.start", plan);
  const waiting = await waitFor(ui, runId, (v) => v.jobs[0]?.step.kind === "waiting");
  const lead = waiting.jobs[0]?.step.at;
  if (!lead) throw new Error("The waiting coordinator lost its assigned thread");
  expect(lead.member).toBe("Home");
  expect(waiting.jobs[1]?.step.kind).toBe("queued");
  expect((await other.call("threads.list", {})).threads.map((t) => t.harness?.account)).toEqual(["personal"]);
  await ui.call("swarms.control", { runId: occupied, action: "stop" });
  const result = await waitFor(ui, runId, (v) => swarmStatus(v) === "done");
  expect(result.jobs[0]?.step).toEqual({ kind: "done", at: lead, text: "resumed" });
  expect(result.jobs[1]?.step.at?.member).toBe("Work");
  expect(result.jobs.map((j) => j.attempt)).toEqual([2, 1]);
  expect((await other.call("threads.list", {})).threads).toHaveLength(1);
  expect(
    (await ui.call("threads.list", {})).threads.filter((t) => t.swarmId === runId).map((t) => t.harness?.account),
  ).toEqual(["business"]);
  expect(JSON.stringify(result)).not.toContain(f.outgoing.token);
}, 25000);

// spec: PRT-646, DMN-1757
test("a remote account cannot be opened as a local thread or used after either end revokes enrollment", async () => {
  await using f = await pair();
  const { ui, other, work, home, plan, outgoing } = f;
  const seat = plan.pool[1];
  if (!seat) throw new Error("Missing test profile");
  const remote = { ...plan, pool: [seat], tasks: [{ id: "only", goal: "work", on: "Home" }] };
  await expect(
    ui.call("harnesses.create", { workspaceId: plan.workspaceId, access: "full", offer: seat.offer }),
  ).rejects.toThrow(/profile|account/i);
  await expect(ui.call("swarms.start", { ...remote, access: "supervised" })).rejects.toThrow(/account|profile/i);
  enroll(work, [], []);
  await expect(ui.call("swarms.start", remote)).rejects.toThrow(/account|profile/i);
  enroll(work, [outgoing], []);
  enroll(home, [], []);
  const { runId } = await ui.call("swarms.start", remote);
  const result = await waitFor(ui, runId, (v) => swarmStatus(v) === "blocked");
  expect(result.jobs[0]?.step).toMatchObject({ kind: "blocked", reason: "unavailable" });
  expect((await other.call("threads.list", {})).threads).toHaveLength(0);
  expect((await ui.call("threads.list", {})).threads).toHaveLength(0);
}, 25000);

// spec: DMN-1758
test("stop during disconnection survives restart at both ends and a late success cannot wake the child", async () => {
  await using f = await pair();
  const { plan, link } = f;
  link.hold();
  const { runId } = await f.ui.call("swarms.start", {
    ...plan,
    tasks: [
      { id: "parent", goal: "delegate", on: "Home" },
      { id: "late", goal: "never", parent: "parent", on: "Work" },
    ],
  });
  await link.delivered();
  link.disconnect();
  const stopped = await f.ui.call("swarms.control", { runId, action: "stop" });
  expect(swarmStatus(stopped)).toBe("stopping");
  await link.refused();
  link.release();
  expect((await f.ui.call("swarms.get", { runId })).jobs.map((j) => j.step.kind)).toEqual(["stopping", "stopped"]);
  await f.restart();
  expect(swarmStatus(await f.ui.call("swarms.get", { runId }))).toBe("stopping");
  link.reconnect();
  const confirmed = await waitFor(f.ui, runId, (v) => swarmStatus(v) === "stopped");
  expect(confirmed.jobs.map((j) => j.step.kind)).toEqual(["stopped", "stopped"]);
  expect(confirmed.jobs[1]?.attempt).toBe(0);
  expect((await f.ui.call("threads.list", {})).threads).toHaveLength(0);
  expect((await f.other.call("threads.list", {})).threads).toHaveLength(1);
  expect(link.actions().filter((a) => a === "send")).toHaveLength(1);
  expect(link.actions().filter((a) => a === "stop").length).toBeGreaterThan(1);
}, 30000);

// spec: DMN-1758
test("both ends can restart with an unobserved reply and the original request is sent only once", async () => {
  await using f = await pair();
  const { plan, link } = f;
  link.hold();
  const request = { ...plan, tasks: [{ id: "report", goal: "report once", on: "Home" }] };
  const { runId } = await f.ui.call("swarms.start", request);
  await link.delivered();
  link.disconnect();
  await f.restart();
  link.release();
  link.reconnect();
  const result = await waitFor(f.ui, runId, (v) => swarmStatus(v) === "done");
  expect(result.jobs[0]?.step).toMatchObject({ kind: "done", text: "started" });
  expect(await f.ui.call("swarms.start", request)).toEqual(result);
  expect(link.actions().filter((a) => a === "send")).toHaveLength(1);
  expect((await f.other.call("threads.list", {})).threads).toHaveLength(1);
}, 30000);

// spec: AGT-540
test("a busy peer can yield an unstarted task but never a pinned conversation", async () => {
  await using f = await pair();
  const { plan, ui, other } = f;
  const [workspace] = (await other.call("workspaces.list", {})).workspaces;
  if (!workspace) throw new Error("Missing test project");
  const workspaceId = workspace.id;
  const [choice] = (await other.call("harnesses.list", { workspaceId })).profiles;
  if (!choice) throw new Error("Missing Home account");
  const remote = {
    ...plan,
    workspaceId,
    requestId: "lock",
    pool: [{ name: "Home", offer: choice.offer }],
    tasks: [{ id: "hold", goal: "wait", on: "Home" }],
  };
  const lock = await other.call("swarms.start", remote);
  await waitFor(other, lock.runId, (v) => v.jobs[0]?.step.kind === "working");
  const preferHome = { ...plan, pool: [...plan.pool].reverse(), tasks: [{ id: "move", goal: "new task" }] };
  const moving = await ui.call("swarms.start", preferHome);
  const moved = await waitFor(ui, moving.runId, (v) => swarmStatus(v) === "done" || swarmStatus(v) === "blocked");
  expect(moved.jobs[0]).toMatchObject({ attempt: 2, refusals: 1, step: { kind: "done", at: { member: "Work" } } });
  expect(f.link.actions().filter((a) => a === "send")).toHaveLength(0);
  const locked = await ui.call("swarms.start", {
    ...preferHome,
    requestId: "pinned",
    tasks: [{ id: "stay", goal: "new task", on: "Home" }],
  });
  expect((await ui.call("swarms.get", { runId: locked.runId })).jobs[0]?.step.kind).toBe("queued");
  await other.call("swarms.control", { runId: lock.runId, action: "stop" });
  const stayed = await waitFor(ui, locked.runId, (v) => swarmStatus(v) === "done");
  expect(stayed.jobs[0]?.step.at?.member).toBe("Home");
  expect(f.link.actions().filter((a) => a === "send")).toHaveLength(1);
}, 30000);
