/** DMN-1757, PRT-646. Two independent daemons, two different Claude logins. */
import { expect, test } from "bun:test";
import { SwarmPlan, swarmStatus } from "@omfp/protocol";
import { enroll, permitWorker } from "./enrolled.ts";
import { configured, waitFor } from "./profiles.ts";
import { client, removeDir } from "./support.ts";

async function pair() {
  const source = configured(),
    destination = configured();
  source.write([source.claude], "work");
  destination.write(
    [{ ...destination.claude, id: "Home", account: "personal", model: "personal", login: "personal@example.invalid" }],
    "home",
  );
  const home = await destination.launch();
  const work = await source.launch();
  const grant = permitWorker(home, "work", "home", "Home", "personal");
  const outgoing = grant.outgoing(home, work.workspaces[0]);
  enroll(work, [outgoing], []);
  const ui = client(work.daemon),
    other = client(home.daemon);
  const close = async () => {
    ui.close();
    other.close();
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
    return { ui, other, work, home, source, destination, outgoing, plan, [Symbol.asyncDispose]: close };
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
