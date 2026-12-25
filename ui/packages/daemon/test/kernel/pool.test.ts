/** DMN-1757, PRT-646. Two independent daemons with separate profiles and workspaces. */
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdirSync, statSync, watch, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Commit, SwarmPlan, swarmStatus } from "@omfp/protocol";
import { commit, git, initialize, repository } from "../swarm/repository.ts";
import { enroll, permitWorker } from "./enrolled.ts";
import { configured, waitFor } from "./profiles.ts";
import { client, removeDir, within } from "./support.ts";
import { wire } from "./wire.ts";

async function pair(repo?: ReturnType<typeof repository>) {
  const source = configured(),
    destination = configured();
  const localProfile = repo ? { ...source.codex, id: "Work", account: "company" } : source.claude;
  source.write([localProfile], "work");
  destination.write(
    [{ ...destination.claude, id: "Home", account: "personal", model: "personal", login: "personal@example.invalid" }],
    "home",
  );
  let home = await destination.launch();
  let work = await source.launch(!!repo);
  const link = wire(() => home.daemon.port);
  const grant = permitWorker(home, "work", "home", "Home", "personal");
  const staging = repo && join(repo.root, "staging.git");
  const outgoing = { ...grant.outgoing(home, work.workspaces[0]), origin: link.origin, ...(staging && { staging }) };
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
    if (repo && staging) {
      const a = work.workspaces[0],
        b = home.workspaces[0];
      if (!a || !b) throw new Error("Missing test projects");
      initialize(a);
      initialize(b);
      git(repo.root, "init", "--bare", "--initial-branch=main", staging);
      enroll(home, [], [{ ...grant.incoming, staging }]);
      writeFileSync(
        join(work.dir, "integrations.json"),
        JSON.stringify({ version: 1, targets: [{ ...repo.target, name: "team", suite: "fast", workspace: a }] }),
      );
    }
    const [workspace] = (await ui.call("workspaces.list", {})).workspaces;
    if (!workspace) throw new Error("Missing test project");
    const workspaceId = workspace.id;
    const local = await ui.call("harnesses.list", { workspaceId });
    const remote = await ui.call("swarms.offers", { workspaceId });
    expect(local.profiles.map((p) => p.identity.node)).toEqual(["work"]);
    expect(remote.profiles.map((p) => p.identity.node)).toEqual(["home"]);
    expect(!!remote.profiles[0]?.staging).toBe(!!repo);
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
      async withoutWindows(until: () => Promise<void>) {
        ui.close();
        other.close();
        await until();
        ui = client(work.daemon);
        other = client(home.daemon);
      },
      async restart(whileStopped?: (dir: string) => void) {
        ui.close();
        other.close();
        await Promise.all([home.stop(), work.stop()]);
        whileStopped?.(work.dataDir);
        home = await destination.launch();
        work = await source.launch(!!repo);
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

// spec: DMN-1787
test("restored Work and Home assignments must still name the enrolled accounts before a turn is sent", async () => {
  await using f = await pair();
  const { runId } = await f.ui.call("swarms.start", {
    ...f.plan,
    budget: { unit: "turns", limit: 1 },
    tasks: [
      { id: "owner", goal: "plan", on: "Work" },
      { id: "a", goal: "write", on: "Work", parent: "owner" },
      { id: "b", goal: "check", on: "Home", parent: "owner" },
    ],
  });
  const held = await waitFor(f.ui, runId, (v) =>
    v.jobs.slice(1).every(({ step }) => step.kind === "blocked" && step.reason === "budget"),
  );
  expect(held.pool.map((p) => p.kind === "native" && p.identity.account)).toEqual(["business", "personal"]);
  await f.restart((dir) => {
    // The row and its stored grants are intact, but the account labels in the snapshot were transposed.
    using db = new Database(join(dir, "omfp.sqlite"));
    const edit = db.query(`UPDATE swarms SET snapshot = json_set(snapshot,
      '$.view.pool[0].identity.account','personal', '$.view.pool[1].identity.account','business') WHERE id = ?`);
    expect(edit.run(runId).changes).toBe(1);
  });
  await f.ui.call("swarms.control", { action: "extend", runId, revision: held.revision, limit: 4 });
  const final = await waitFor(f.ui, runId, (v) =>
    v.jobs.slice(1).every(({ step }) => step.kind !== "queued" && step.kind !== "working"),
  );
  expect(final.jobs.slice(1).map(({ step }) => step)).toEqual([
    { kind: "blocked", reason: "grant" },
    { kind: "blocked", reason: "grant" },
  ]);
  expect(f.link.actions()).not.toContain("send");
  expect((await f.other.call("threads.list", {})).threads).toHaveLength(0);
  expect((await f.ui.call("threads.list", {})).threads).toHaveLength(1);
}, 30000);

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

/** Wait on Git even when there is no client. Polling the daemon through a whole repair starves its hosts under load. */
async function published<T>(destination: string, link: ReturnType<typeof wire>, start: () => T) {
  git(destination, "config", "core.logAllRefUpdates", "always");
  const history = join(destination, "logs", "refs", "heads");
  mkdirSync(history, { recursive: true });
  const size = () => statSync(join(history, "main"), { throwIfNoEntry: false })?.size ?? 0;
  const before = size();
  const update = Promise.withResolvers<void>();
  const watcher = watch(history, () => {
    if (size() > before) update.resolve();
  });
  try {
    const reply = await start();
    await within("one Git branch update", update.promise, () => link.actions().join(","), 30_000);
    return reply;
  } finally {
    watcher.close();
  }
}

// spec: DMN-1762, AGT-541, AGT-546
test("two writers and two reviewers exchange commits in both directions, only the origin publishes", async () => {
  using repo = repository();
  repo.target.check = ["git", "ls-files", "--error-unmatch", "--", "queue", "panel"];
  await using f = await pair(repo);
  const { ui, plan, outgoing } = f;
  const { destination } = repo.target;
  const [target] = await ui.call("swarms.targets", { workspaceId: plan.workspaceId });
  if (!target || !outgoing.staging) throw new Error("The project must allow delivery and staging");
  const request = SwarmPlan({
    ...plan,
    pool: [...plan.pool, { name: "Pi", offer: "pi" }],
    target,
    tasks: [
      { id: "lead", goal: "report", on: "Work" },
      { id: "queue", goal: "write queue", parent: "lead", role: "writer", on: "Work" },
      { id: "panel", goal: "write panel", parent: "lead", role: "writer", on: "Home" },
      { id: "review-queue", goal: "review queue", role: "reviewer", parent: "queue", on: "Home" },
      { id: "review-panel", goal: "review panel", role: "reviewer", parent: "panel", on: "Pi" },
    ],
  });
  f.link.hold();
  const { runId } = await ui.call("swarms.start", request);
  await f.withoutWindows(async () => {
    await f.link.delivered();
    await published(destination, f.link, () => f.link.release());
  });
  const result = await waitFor(f.ui, runId, (v) => swarmStatus(v) !== "running");
  expect(result.jobs.map((j) => j.step.kind)).toEqual(["done", "done", "done", "done", "done"]);
  expect(result.jobs.map((j) => j.attempt)).toEqual([2, 2, 2, 1, 1]);
  expect(result.jobs[1]?.commit).toBe(result.jobs[3]?.commit);
  expect(result.jobs[2]?.commit).toBe(result.jobs[4]?.commit);
  expect(result.jobs[1]?.commit).not.toBe(result.jobs[2]?.commit);
  expect(result.publication).toEqual({
    kind: "confirmed",
    from: repo.base,
    commit: Commit(git(repo.target.destination, "rev-parse", "HEAD")),
  });
  expect(git(repo.target.destination, "ls-tree", "--name-only", "HEAD")).toBe("base\npanel\nqueue");
  expect(git(outgoing.staging, "for-each-ref", "refs/heads/")).toBe("");
  const local = (await f.ui.call("threads.list", {})).threads;
  const remote = (await f.other.call("threads.list", {})).threads;
  expect(local.map((t) => t.harness?.kind ?? "pi").sort()).toEqual(["codex", "codex", "pi"]);
  expect(remote.map((t) => t.harness?.kind)).toEqual(["claude", "claude"]);
  expect(result.jobs[4]?.step).toMatchObject({
    kind: "done",
    text: `APPROVE ${result.jobs[2]?.commit}\nChecked the panel file.`,
  });
  for (const thread of [...local, ...remote]) {
    expect(thread.settled).toBe(true);
    expect(thread.agentJobs?.filter((j) => j.state === "running") ?? []).toEqual([]);
  }
  expect(JSON.stringify(result)).not.toContain(outgoing.staging);
  await f.restart();
  expect(await f.ui.call("swarms.start", request)).toEqual(result);
  expect(f.link.actions().filter((a) => a === "send")).toHaveLength(3);
  expect(git(destination, "reflog", "show", "--format=%H", "refs/heads/main")).toBe(
    git(destination, "rev-parse", "HEAD"),
  );
}, 55000);

// spec: DMN-1758, DMN-1762, AGT-541
test("a successful but disconnected review cannot publish after stop and restart", async () => {
  using repo = repository();
  await using f = await pair(repo);
  const { ui, plan, link } = f;
  const [target] = await ui.call("swarms.targets", { workspaceId: plan.workspaceId });
  if (!target) throw new Error("Missing integration permission");
  const checked = SwarmPlan({
    ...plan,
    target,
    tasks: [
      { id: "lead", goal: "report", on: "Work" },
      { id: "queue", goal: "write queue", parent: "lead", role: "writer", on: "Work" },
      { id: "review", goal: "review queue", role: "reviewer", parent: "queue", on: "Home" },
    ],
  });
  link.hold();
  const { runId } = await ui.call("swarms.start", checked);
  await link.delivered();
  link.disconnect();
  const held = await ui.call("swarms.control", { runId, action: "stop" });
  expect(swarmStatus(held)).toBe("stopping");
  await link.refused();
  await f.restart();
  link.release();
  link.reconnect();
  const stopped = await waitFor(f.ui, runId, (v) => swarmStatus(v) === "stopped");
  expect(stopped.jobs.map((j) => j.step.kind)).toEqual(["stopped", "stopped", "stopped"]);
  expect(stopped.publication).toBeUndefined();
  expect(await f.ui.call("swarms.start", checked)).toEqual(stopped);
  expect(git(repo.target.destination, "rev-parse", "HEAD")).toBe(repo.base);
}, 40000);

// spec: DMN-1779, DMN-1780, AGT-548
test.each(["conflict", "checks"] as const)(
  "repair after %s locally, review a new commit and check the whole result again",
  async (reason) => {
    using repo = repository();
    repo.target.check = ["git", "ls-files", "--error-unmatch", "--", "queue", "resolved"];
    await using f = await pair(repo);
    const { ui, plan } = f;
    const [target] = await ui.call("swarms.targets", { workspaceId: plan.workspaceId });
    if (!target) throw new Error("No target for the repair.");
    const input = SwarmPlan({
      ...plan,
      slots: 1,
      repairOn: "Work",
      target,
      tasks: [
        { id: "lead", goal: "report", on: "Work" },
        { id: "queue", goal: "write queue", parent: "lead", role: "writer", on: "Home" },
        { id: "review", goal: "review queue", role: "reviewer", parent: "queue", on: "Work" },
      ],
    });
    await expect(ui.call("swarms.start", { ...input, repairOn: "Home" })).rejects.toThrow(/local/);
    expect(f.link.actions().filter((a) => a === "send")).toHaveLength(0);
    if (reason === "conflict") {
      commit(repo.cwd, "queue", "other");
      repo.advance();
    }
    const from = Commit(git(repo.target.destination, "rev-parse", "HEAD"));
    const { runId } = await published(repo.target.destination, f.link, () => ui.call("swarms.start", input));
    const result = await waitFor(ui, runId, (v) => swarmStatus(v) !== "running");
    const repair = result.jobs[3];
    expect(repair?.repair).toMatchObject({ kind: reason, from, patches: [result.jobs[1]?.commit] });
    expect(repair?.step.at?.member).toBe("Work");
    expect(result.jobs[4]?.commit).toBe(repair?.commit);
    expect(result.jobs[4]?.step).toMatchObject({ kind: "done", text: `APPROVE ${repair?.commit}` });
    expect(result.jobs[0]?.attempt).toBe(3);
    const destination = repo.target.destination;
    expect(result.publication).toEqual({
      kind: "confirmed",
      from,
      commit: Commit(git(destination, "rev-parse", "HEAD")),
    });
    expect(git(destination, "show", "HEAD:queue")).toBe("queue");
    expect(git(destination, "show", "HEAD:resolved")).toBe("repaired");
    expect(git(destination, "merge-base", "--is-ancestor", result.jobs[1]?.commit ?? "missing", "HEAD")).toBe("");
    expect((await ui.call("swarms.start", input)).runId).toBe(runId);
  },
  45000,
);
