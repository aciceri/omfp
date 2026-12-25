/** Real daemon, enrolled receiver and local native SDK fixture (DMN-1754). */
import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { Commit } from "@omfp/protocol";
import { exchange } from "../../src/peer/channel.ts";
import { Peers } from "../../src/peer/pool.ts";
import { Checkout, type Command } from "../../src/peer/protocol.ts";
import { Staging } from "../../src/swarm/git.ts";
import { git, initialize, repository } from "../swarm/repository.ts";
import { enroll, permitWorker } from "./enrolled.ts";
import { configured, waitFor } from "./profiles.ts";
import { client, removeDir } from "./support.ts";

// spec: DMN-1754
test("only the chosen peer may continue a paid turn, including across restart", async () => {
  const f = configured();
  let worker = await f.launch();
  let window = client(worker.daemon);
  const grant = permitWorker(worker);
  const call = (cmd: Command) => exchange(grant.outgoing(worker), "work", cmd);
  try {
    const offer = await call({ action: "offer" });
    if (offer.kind !== "seat") throw new Error("The test worker did not offer the configured seat");
    expect(offer.busy).toBe(false);
    const ticket = { run: "batch", thread: "primary", task: "review", attempt: 1 };
    const send = (attempt: number, text: string): Command => ({
      action: "send",
      ticket: { ...ticket, attempt },
      text,
      until: Date.now() + 60_000,
      grant: offer.seat.revision,
    });
    const result = async (attempt: number) => {
      const start = performance.now();
      for (;;) {
        const reply = await call({ action: "read", ticket: { ...ticket, attempt } });
        if (reply.kind !== "working" && reply.kind !== "stopping") return reply;
        if (performance.now() - start > 12000) throw new Error("Timed out waiting for the receiver's native thread");
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    };
    const first = send(1, "review");
    expect(await call(first)).toEqual({ kind: "working" });
    expect(await result(1)).toEqual({ kind: "done", text: "started" });
    const [thread] = (await window.call("threads.list", {})).threads;
    if (!thread?.swarmId) throw new Error("Peer should own a managed thread");
    const runId = thread.swarmId;
    expect((await window.call("swarms.get", { runId })).received).toBe("work");
    await expect(window.call("swarms.control", { runId, action: "pause" })).rejects.toThrow(/peer/i);
    await expect(window.call("thread.prompt", { threadId: thread.id, text: "external" })).rejects.toThrow(/swarm/i);
    window.close();
    await worker.stop();
    worker = await f.launch();
    window = client(worker.daemon);
    expect(await call(first)).toEqual({ kind: "done", text: "started" });
    expect(await call(send(2, "follow up"))).toEqual({ kind: "working" });
    expect(await result(2)).toEqual({ kind: "done", text: "resumed" });
    expect((await window.call("threads.list", {})).threads.map((t) => t.id)).toEqual([thread.id]);
    expect(await call(send(3, "wait"))).toEqual({ kind: "working" });
    expect(await call({ action: "offer" })).toMatchObject({ kind: "seat", busy: true });
    await call({ action: "stop", ticket: { ...ticket, attempt: 3 } });
    expect(await result(3)).toEqual({ kind: "stopped" });
    enroll(worker, [], []);
    await expect(call(send(4, "forbidden"))).rejects.toThrow(/worker response/);
    expect((await window.call("threads.list", {})).threads).toHaveLength(1);
  } finally {
    window.close();
    await worker.stop();
    removeDir(worker);
  }
}, 30000);

// spec: DMN-1816, DMN-1751
test("peers can enroll only the checked worker and lose the grant if its check changes", async () => {
  const f = configured();
  const base = { ...f.claude, login: undefined, tools: "omfp", includeNativeChats: true };
  const set = (login: string) => f.write([{ ...base, checkedWorker: { id: "Remote", login } }]);
  set(f.claude.login);
  const worker = await f.launch();
  const clientWindow = client(worker.daemon);
  try {
    const unchecked = permitWorker(worker);
    expect(await exchange(unchecked.outgoing(worker), "work", { action: "offer" })).toEqual({ kind: "declined" });
    const permit = permitWorker(worker, "work", "local", "Remote");
    const call = (cmd: Command) => exchange(permit.outgoing(worker), "work", cmd);
    const offer = await call({ action: "offer" });
    if (offer.kind !== "seat") throw new Error("The new worker should be available on its own grant.");
    expect(offer.seat.identity).toMatchObject({ id: "Remote", checksLogin: true, tools: "native" });
    expect(JSON.stringify(offer)).not.toContain(f.claude.login);
    set("changed@example.invalid");
    const send = (grant: string): Command => ({
      action: "send",
      grant,
      text: "review",
      until: Date.now() + 60_000,
      ticket: { run: "check", task: "verify", thread: "checked", attempt: 1 },
    });
    expect(await call(send(offer.seat.revision))).toEqual({ kind: "declined" });
    expect((await clientWindow.call("threads.list", {})).threads).toHaveLength(0);
    const fresh = await call({ action: "offer" });
    if (fresh.kind !== "seat") throw new Error("The changed worker should offer a distinct revision.");
    expect(fresh.seat.revision).not.toBe(offer.seat.revision);
    expect((await call(send(fresh.seat.revision))).kind).toBe("working");
    const [workspace] = (await clientWindow.call("workspaces.list", {})).workspaces;
    if (!workspace) throw new Error("Missing test workspace");
    const [received] = (await clientWindow.call("swarms.list", { workspaceId: workspace.id })).runs;
    if (!received) throw new Error("The receiving daemon lost the managed run.");
    const run = await waitFor(
      clientWindow,
      received.runId,
      (v) => v.jobs[0]?.step.kind !== "working" && v.jobs[0]?.step.kind !== "queued",
    );
    expect(run.jobs[0]?.step).toMatchObject({ kind: "blocked", reason: "grant" });
    set(f.claude.login);
    const restored = await call({ action: "offer" });
    expect(restored).toMatchObject({ kind: "seat", seat: offer.seat });
    const otherTicket = { run: "retry", task: "verify", thread: "checked", attempt: 1 };
    const allowed = await call({
      action: "send",
      ticket: otherTicket,
      grant: offer.seat.revision,
      text: "review",
      until: Date.now() + 60_000,
    });
    expect(allowed.kind).toBe("working");
    const other = (await clientWindow.call("swarms.list", { workspaceId: workspace.id })).runs.find(
      (r) => r.runId !== received.runId,
    );
    if (!other) throw new Error("Missing the checked worker's second run.");
    const verified = await waitFor(clientWindow, other.runId, (v) => v.jobs[0]?.step.kind === "done");
    expect(verified.jobs[0]?.step).toMatchObject({ kind: "done", text: "started" });
    expect(await call({ action: "read", ticket: otherTicket })).toEqual({ kind: "done", text: "started" });
  } finally {
    clientWindow.close();
    await worker.stop();
    removeDir(worker);
  }
}, 25000);

// spec: DMN-1754
test("revoking a peer during the final SDK account check releases no prompt", async () => {
  const f = configured();
  f.write([{ ...f.claude, model: "withdraw" }]);
  const worker = await f.launch();
  const window = client(worker.daemon);
  const grant = permitWorker(worker);
  const call = (cmd: Command) => exchange(grant.outgoing(worker), "work", cmd);
  try {
    const offer = await call({ action: "offer" });
    if (offer.kind !== "seat") throw new Error("Missing test grant");
    const ticket = { run: "batch", thread: "primary", task: "review", attempt: 1 };
    const sent = await call({
      action: "send",
      ticket,
      text: "review",
      until: Date.now() + 60_000,
      grant: offer.seat.revision,
    });
    expect(sent.kind).toBe("working");
    const [workspace] = (await window.call("workspaces.list", {})).workspaces;
    if (!workspace) throw new Error("Missing test workspace");
    const [summary] = (await window.call("swarms.list", { workspaceId: workspace.id })).runs;
    if (!summary) throw new Error("Missing received run");
    const run = await waitFor(window, summary.runId, (v) => v.jobs[0]?.step.kind !== "working");
    expect(run.jobs[0]?.step).toMatchObject({ kind: "blocked", reason: "grant" });
    await expect(call({ action: "offer" })).rejects.toThrow(/worker response/);
    expect(existsSync(join(workspace.path, "unexpected-request"))).toBe(false);
  } finally {
    window.close();
    await worker.stop();
    removeDir(worker);
  }
}, 20000);

// spec: DMN-1755
test("only live peer offers for this project and direction leave the daemon", async () => {
  const source = configured();
  source.write([source.claude], "work");
  const work = await source.launch();
  const home = await configured().launch();
  try {
    const [cwd, other] = work.workspaces;
    if (!cwd || !other) throw new Error("Missing test project");
    const grant = permitWorker(home);
    const outgoing = grant.outgoing(home, cwd);
    enroll(work, [outgoing], []);
    const peers = new Peers(work.dir);
    const first = peers.list(cwd);
    expect(peers.list(cwd)).toBe(first);
    const catalog = await first;
    expect(catalog.unavailable).toBe(0);
    const [option] = catalog.profiles;
    if (!option) throw new Error("Missing remote account");
    expect(option).toMatchObject({ identity: { account: "business", id: "Work", node: "local" }, busy: false });
    expect((await peers.list(other)).profiles).toEqual([]);
    const binding = peers.enroll(cwd, "userAlias", option.offer);
    expect(binding).toMatchObject({ member: { name: "userAlias", identity: option.identity }, peer: { slots: 1 } });
    expect(peers.enroll(other, "alias", option.offer)).toBeUndefined();
    expect(new Peers(work.dir).enroll(cwd, "alias", option.offer)).toBeUndefined();
    for (const secret of [home.dir, work.dir, outgoing.token, outgoing.origin, source.claude.login])
      expect(JSON.stringify({ catalog, binding })).not.toContain(secret);
    enroll(work, [{ ...outgoing, account: "different" }], []);
    expect(await peers.list(cwd)).toEqual({ profiles: [], unavailable: 1 });
    expect(peers.enroll(cwd, "alias", option.offer)).toBeUndefined();
    enroll(work, [outgoing], []);
    expect(peers.enroll(cwd, "alias", option.offer)).toBeUndefined();
    expect((await peers.list(cwd)).profiles[0]?.offer).toBe(option.offer);
    source.write([source.claude], "renamed");
    expect(peers.enroll(cwd, "alias", option.offer)).toBeUndefined();
    expect(await peers.list(cwd)).toEqual({ profiles: [], unavailable: 1 });
  } finally {
    await Promise.all([home.stop(), work.stop()]);
    removeDir(home);
    removeDir(work);
  }
}, 20000);

// spec: DMN-1761
test("only enrolled staging can exchange a worker commit and the reviewer receives that exact checkout", async () => {
  using repo = repository();
  const profiles = configured();
  let worker = await profiles.launch();
  const permit = permitWorker(worker);
  const call = (cmd: Command) => exchange(permit.outgoing(worker), "work", cmd);
  try {
    const cwd = worker.workspaces[0];
    if (!cwd) throw new Error("Missing test project");
    initialize(cwd);
    const staging = join(repo.root, "staging.git");
    git(repo.root, "init", "--bare", "--initial-branch=main", staging);
    const transfer = new Staging(repo.cwd, repo.scratch, new AbortController().signal, () => {}, staging);
    await transfer.share(repo.base, repo.base);
    const writer = Checkout({ base: repo.base, start: repo.base, role: "writer" });
    const ticket = { run: "origin", task: "queue", thread: "worker", attempt: 1 };
    const request = {
      action: "send",
      ticket,
      checkout: writer,
      until: Date.now() + 60_000,
      text: "write queue",
    } as const;
    const before = await call({ action: "offer" });
    if (before.kind !== "seat") throw new Error("Missing worker");
    expect(await call({ ...request, grant: before.seat.revision })).toEqual({ kind: "declined" });
    enroll(worker, [], [{ ...permit.incoming, staging }]);
    const current = await call({ action: "offer" });
    if (current.kind !== "seat" || !current.seat.staging) throw new Error("Missing staging capability");
    const grant = current.seat.revision;
    async function run(cmd: Extract<Command, { action: "send" }>) {
      expect(await call(cmd)).toEqual({ kind: "working" });
      const start = performance.now();
      while (performance.now() - start < 15_000) {
        const reply = await call({ action: "read", ticket: cmd.ticket });
        if (reply.kind !== "working") return reply;
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      throw new Error("Timed out waiting for the peer checkout");
    }
    const result = await run({ ...request, grant });
    if (result.kind !== "done" || !result.commit)
      throw new Error(`The worker did not report its commit. Result ${result.kind}.`);
    const commit = Commit(result.text);
    expect(result.commit).toBe(commit);
    await transfer.receive(repo.base, commit);
    expect(git(repo.cwd, "show", `${commit}:queue`)).toBe("queue");
    await worker.stop();
    worker = await profiles.launch();
    expect(await call({ action: "read", ticket })).toEqual(result);
    expect(await call({ ...request, grant })).toEqual(result);
    const reviewer = Checkout({ role: "reviewer", start: commit, base: repo.base });
    expect(await call({ ...request, grant, checkout: reviewer, ticket: { ...ticket, attempt: 2 } })).toEqual({
      kind: "declined",
    });
    const verdict = await run({
      ...request,
      grant,
      text: "review queue",
      checkout: reviewer,
      ticket: { ...ticket, thread: "other", task: "review" },
    });
    expect(verdict).toEqual({ kind: "done", text: `APPROVE ${commit}`, commit });
    expect(git(repo.target.destination, "rev-parse", "HEAD")).toBe(repo.base);
    expect(git(staging, "for-each-ref", "refs/heads/")).toBe("");
  } finally {
    await worker.stop();
    removeDir(worker);
  }
}, 30000);

// spec: DMN-1760
test("private staging requires both ends to opt in and never exposes a Git destination", async () => {
  const source = configured();
  source.write([source.claude], "work");
  const work = await source.launch();
  const home = await configured().launch();
  try {
    const [cwd] = work.workspaces;
    if (!cwd) throw new Error("Missing test project");
    const grant = permitWorker(home);
    const outgoing = grant.outgoing(home, cwd);
    const staging = join(work.dir, "private.git");
    const peers = new Peers(work.dir);
    enroll(work, [{ ...outgoing, staging }], []);
    const check = async (enabled: boolean) => {
      const [profile] = (await peers.list(cwd)).profiles;
      if (!profile) throw new Error("Missing test profile");
      const entry = peers.enroll(cwd, "remote", profile.offer);
      expect(!!profile.staging).toBe(enabled);
      expect(!!entry?.peer.staging).toBe(enabled);
      expect(JSON.stringify({ profile, entry })).not.toContain(staging);
      return profile.offer;
    };
    await check(false);
    enroll(home, [], [{ ...grant.incoming, staging }]);
    const old = await check(true);
    enroll(work, [outgoing], []);
    expect(peers.enroll(cwd, "remote", old)).toBeUndefined();
    await check(false);
    enroll(work, [{ ...outgoing, staging: "file:///not-an-enrolled-origin" }], []);
    await expect(peers.list(cwd)).rejects.toThrow(/peers.json/);
  } finally {
    await Promise.all([home.stop(), work.stop()]);
    removeDir(home);
    removeDir(work);
  }
}, 20000);
