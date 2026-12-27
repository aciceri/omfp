/** PRT-654, DMN-1799, DMN-1800, DMN-1801, DMN-1803. A phone moves between daemons without granting either a worker. */
import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { chmodSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { decode } from "@omfp/core";
import { HandoffId, threadTopic } from "@omfp/protocol";
import { ManualClock } from "../../src/features/jobs/clock.ts";
import { paired, pathName } from "../../src/handoff/pairing.ts";
import { configured } from "./profiles.ts";
import { client, RawSocket, removeDir, type TestDaemon, testDaemon, until, within } from "./support.ts";

const origin = (t: TestDaemon) => `http://127.0.0.1:${t.daemon.port}`;
const path = (t: TestDaemon) => join(t.dir, "handoffs.json");
function pair(work: TestDaemon, home: TestDaemon) {
  const token = randomBytes(32).toString("hex");
  const link = (local: TestDaemon, other: TestDaemon, node: string, remote: string) => {
    const rule = { project: "atlas", workspace: local.workspaces[0], node: remote, origin: origin(other), token };
    const write = (...links: readonly unknown[]) =>
      writeFileSync(path(local), JSON.stringify({ version: 1, node, links }), { mode: 0o600 });
    write(rule);
    return { rule, write };
  };
  return { work: link(work, home, "Work", "Home"), home: link(home, work, "Home", "Work") };
}
async function project(c: ReturnType<typeof client>) {
  const [first, other] = (await c.call("workspaces.list", {})).workspaces;
  if (!first || !other) throw new Error("Missing workspaces in the handoff fixture");
  const { profiles } = await c.call("harnesses.list", { workspaceId: first.id });
  return { workspaceId: first.id, other: other.id, profiles };
}

// spec: PRT-654, DMN-1799, DMN-1800, DMN-1801, DMN-1802
test("a reviewed draft crosses machines, opens exactly once in the chosen harness and links back after restart", async () => {
  const a = configured(),
    b = configured();
  a.write([a.claude], "Work");
  b.write([{ ...b.codex, access: "supervised" }], "Home");
  const work = await a.launch();
  let home = await b.launch();
  const left = client(work.daemon);
  let right = client(home.daemon);
  try {
    const { workspaceId, profiles } = await project(left),
      dest = await project(right);
    const from = profiles[0],
      to = dest.profiles[0];
    if (!from || !to) throw new Error("The accounts must be available");
    const source = await left.call("harnesses.create", {
      workspaceId,
      offer: from.offer,
      access: "full",
      prompt: "left behind",
    });
    const query = { workspaceId, threadId: source.id };
    expect(await left.call("handoffs.list", query)).toEqual({ targets: [], links: [] });
    expect(await right.call("handoffs.inbox", {})).toEqual({ paired: false, pending: [] });
    const rules = pair(work, home);
    const list = await left.call("handoffs.list", query);
    const target = list.targets[0];
    if (!target) throw new Error("No matching destination");
    expect(target).toMatchObject({ node: "Home", project: "atlas", origin: origin(home) });
    expect(JSON.stringify(list)).not.toContain(rules.work.rule.token);
    const id = crypto.randomUUID();
    const request = { ...query, id, offer: target.offer, prompt: "an editable note" };
    expect(await left.call("handoffs.send", request)).toEqual({ id });
    expect(await left.call("handoffs.send", request)).toEqual({ id });
    await expect(left.call("handoffs.send", { ...request, prompt: "another assignment" })).rejects.toThrow(
      /different|changed|reuse/,
    );
    expect((await left.call("handoffs.list", query)).links).toMatchObject([{ id, side: "sent", node: "Home" }]);
    expect(await left.call("handoffs.open", { id })).toEqual({ kind: "thread", id, ...query });
    const inbox = await right.call("handoffs.inbox", {});
    expect(inbox.pending).toMatchObject([{ id, node: "Work", project: "atlas", workspaceId: dest.workspaceId }]);
    expect(JSON.stringify(inbox)).not.toContain(request.prompt);
    const draft = await right.call("handoffs.open", { id });
    if (draft.kind !== "draft") throw new Error("Nothing has accepted the draft");
    expect(draft).toMatchObject({
      id,
      workspaceId: dest.workspaceId,
      prompt: request.prompt,
      node: "Work",
      origin: origin(work),
    });
    for (const secret of [source.id, work.dir, "left behind", rules.home.rule.token, from.offer])
      expect(JSON.stringify(draft)).not.toContain(secret);
    expect((await right.call("threads.list", {})).threads).toHaveLength(0);
    const start = {
      id,
      grant: draft.grant,
      workspaceId: dest.workspaceId,
      offer: to.offer,
      access: to.identity.access,
      prompt: "reviewed on this phone",
    };
    const raw = await RawSocket.ready(home.daemon);
    try {
      for (const bad of [
        { offer: from.offer },
        { access: "full" },
        { workspaceId: dest.other },
        { grant: "0".repeat(64) },
        { prompt: " " },
        { threadId: source.id },
        { argv: ["sh"] },
      ])
        expect(await raw.request("handoffs.start", { ...start, ...bad })).toMatchObject({ ok: false });
    } finally {
      raw.close();
    }
    expect((await right.call("threads.list", {})).threads).toHaveLength(0);
    const outcomes = await Promise.allSettled([
      right.call("handoffs.start", start),
      right.call("handoffs.start", start),
    ]);
    expect(outcomes.filter((o) => o.status === "fulfilled")).toHaveLength(1);
    const [created] = (await right.call("threads.list", {})).threads;
    if (!created) throw new Error("No resulting thread");
    expect(created.harness).toEqual(to.identity);
    expect(created.title).toBe(start.prompt);
    right.subscribe(threadTopic(created.id));
    await until(
      right,
      "new turn",
      (m) => m.thread(created.id)?.state.settled === true && !!m.thread(created.id)?.state.transcript.length,
    );
    const text = JSON.stringify(right.model.thread(created.id)?.state.transcript);
    expect(text).toContain(start.prompt);
    expect(text).not.toContain(request.prompt);
    expect(text).not.toContain("left behind");
    expect((await right.call("handoffs.inbox", {})).pending).toHaveLength(0);
    expect(await left.call("handoffs.send", request)).toEqual({ id });
    expect((await right.call("threads.list", {})).threads).toHaveLength(1);
    right.close();
    await home.stop();
    home = await b.launch();
    right = client(home.daemon);
    const here = { workspaceId: dest.workspaceId, threadId: created.id };
    expect(await right.call("handoffs.open", { id })).toEqual({ kind: "thread", id, ...here });
    expect((await right.call("handoffs.list", here)).links).toMatchObject([
      { id, node: "Work", side: "received", origin: origin(work) },
    ]);
    await expect(right.call("handoffs.start", start)).rejects.toThrow();
    expect((await right.call("threads.list", {})).threads).toHaveLength(1);
    expect((await left.call("threads.list", {})).threads.map((t) => t.id)).toEqual([source.id]);
  } finally {
    left.close();
    right.close();
    await Promise.all([home.stop(), work.stop()]);
    removeDir(work);
    removeDir(home);
  }
});

// spec: DMN-1803
test("one missing or replaced checkout cannot hide another project or accept an old review", async () => {
  const a = configured(),
    b = configured();
  const parent = join(b.paths.dir, "alpha");
  const work = await a.launch(),
    home = await testDaemon(
      { configDir: b.paths.dir },
      { ...b.paths, workspaces: [join(parent, "src"), join(b.paths.dir, "beta")] },
    );
  const left = client(work.daemon),
    right = client(home.daemon);
  try {
    const { workspaceId, profiles } = await project(left);
    const from = profiles[0],
      root = home.workspaces[0],
      other = home.workspaces[1];
    if (!from || !root || !other) throw new Error("The test needs two distinct projects and one sending account");
    const { id: threadId } = await left.call("harnesses.create", { workspaceId, offer: from.offer, access: "full" });
    const rules = pair(work, home);
    const reverse = { token: randomBytes(32).toString("hex"), project: "backup" };
    rules.work.write(rules.work.rule, { ...rules.work.rule, ...reverse });
    rules.home.write(rules.home.rule, { ...rules.home.rule, ...reverse, workspace: other });
    const query = { workspaceId, threadId };
    const { targets } = await left.call("handoffs.list", query);
    const send = async (project: string) => {
      const target = targets.find((t) => t.project === project);
      if (!target) throw new Error("Missing paired project");
      return left.call("handoffs.send", { ...query, id: crypto.randomUUID(), offer: target.offer, prompt: "review" });
    };
    const saved = await send("atlas");
    const draft = await right.call("handoffs.open", saved);
    if (draft.kind !== "draft") throw new Error("Expected a draft before detaching the project");
    const backup = await send("backup");
    const pending = async () => (await right.call("handoffs.inbox", {})).pending.map((p) => p.id);
    const parked = join(home.dir, "parked");
    renameSync(root, parked);
    expect(await pending()).toEqual([backup.id]);
    await expect(right.call("handoffs.open", saved)).rejects.toThrow(/no longer available/);
    writeFileSync(root, "not a workspace");
    expect(await pending()).toEqual([backup.id]);
    await expect(send("atlas")).rejects.toThrow(/confirm/);
    await expect(
      right.call("handoffs.start", {
        ...saved,
        grant: draft.grant,
        workspaceId: draft.workspaceId,
        offer: "pi",
        access: "supervised",
        prompt: "check",
      }),
    ).rejects.toThrow(/no longer available/);
    expect((await right.call("threads.list", {})).threads).toHaveLength(0);
    unlinkSync(root);
    symlinkSync(other, root);
    expect(await pending()).toEqual([backup.id]);
    unlinkSync(root);
    renameSync(parked, root);
    // A redirect loop in an ancestor makes even the directory lookup fail.
    renameSync(parent, parked);
    symlinkSync(parent, parent);
    try {
      expect(await pending()).toEqual([backup.id]);
      await expect(right.call("handoffs.open", saved)).rejects.toThrow(/no longer available/);
    } finally {
      unlinkSync(parent);
      renameSync(parked, parent);
    }
    expect(await pending()).toEqual([backup.id, saved.id]);
  } finally {
    left.close();
    right.close();
    await Promise.all([work.stop(), home.stop()]);
    removeDir(work);
    removeDir(home);
  }
});

// spec: DMN-1801
test("when the receiving host fails before its first turn, reopening permits a new account choice", async () => {
  const a = configured(),
    b = configured();
  const work = await a.launch(),
    home = await b.launch();
  const left = client(work.daemon),
    right = client(home.daemon);
  try {
    const { workspaceId, profiles } = await project(left),
      remote = await project(right);
    pair(work, home);
    const from = profiles[0],
      local = remote.profiles[0];
    if (!from || !local) throw new Error("Missing test profiles");
    const { id: threadId } = await left.call("harnesses.create", { workspaceId, offer: from.offer, access: "full" });
    const target = (await left.call("handoffs.list", { workspaceId, threadId })).targets[0];
    if (!target) throw new Error("Missing target");
    const ref = await left.call("handoffs.send", {
      workspaceId,
      threadId,
      id: crypto.randomUUID(),
      offer: target.offer,
      prompt: "one note",
    });
    const draft = await right.call("handoffs.open", ref);
    if (draft.kind !== "draft") throw new Error("Unexpected activation");
    const request = {
      ...ref,
      grant: draft.grant,
      workspaceId: draft.workspaceId,
      offer: "pi",
      access: "supervised",
      prompt: "new instructions",
    } as const;
    await expect(right.call("handoffs.start", request)).rejects.toThrow();
    expect((await right.call("threads.list", {})).threads).toHaveLength(0);
    const again = await right.call("handoffs.open", ref);
    if (again.kind !== "draft") throw new Error("Expected to reopen the draft");
    expect(again.prompt).toBe(draft.prompt);
    expect(again.grant).not.toBe(draft.grant);
    const ready = { ...request, offer: local.offer, access: local.identity.access };
    await expect(right.call("handoffs.start", ready)).rejects.toThrow();
    const opened = await right.call("handoffs.start", { ...ready, grant: again.grant });
    expect(opened.harness).toEqual(local.identity);
  } finally {
    left.close();
    right.close();
    await Promise.all([work.stop(), home.stop()]);
    removeDir(work);
    removeDir(home);
  }
}, 30000);

// spec: DMN-1799, DMN-1800, DMN-1801
test("a lost acknowledgement can be retried, a workspace cannot read the inbox, and Pi can take the note back", async () => {
  const a = configured(),
    b = configured();
  const work = await testDaemon({ configDir: a.paths.dir }, a.paths);
  const home = await testDaemon({ configDir: b.paths.dir }, b.paths);
  const left = client(work.daemon),
    right = client(home.daemon);
  const frames: unknown[] = [];
  const bridge = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const text = await req.text();
      frames.push(JSON.parse(text));
      const response = await fetch(origin(home) + new URL(req.url).pathname, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: req.headers.get("authorization") ?? "" },
        body: text,
      });
      if (frames.length === 1) {
        await response.arrayBuffer();
        return new Response(null, { status: 502 });
      }
      return response;
    },
  });
  try {
    const { workspaceId } = await project(left),
      remote = await project(right);
    const links = pair(work, home);
    links.work.write({ ...links.work.rule, origin: bridge.url.origin });
    const thread = await left.call("threads.create", {
      workspace: { id: workspaceId },
      prompt: "message never sent to the other machine",
    });
    const query = { workspaceId, threadId: thread.id };
    const target = (await left.call("handoffs.list", query)).targets[0];
    if (!target) throw new Error("Missing transfer destination");
    const input = { ...query, id: crypto.randomUUID(), offer: target.offer, prompt: "one small note" };
    await expect(left.call("handoffs.send", input)).rejects.toThrow(/confirm/);
    const readInbox = async () => (await right.call("handoffs.inbox", {})).pending;
    const [unconfirmed] = await readInbox();
    expect(unconfirmed?.id).toBe(input.id);
    const ack = await left.call("handoffs.send", input);
    const only = { version: 1, id: input.id, from: "Work", to: "Home", project: "atlas", prompt: input.prompt };
    expect(frames).toEqual([only, only]);
    expect(await readInbox()).toHaveLength(1);
    const draft = await right.call("handoffs.open", ack);
    if (draft.kind !== "draft") throw new Error("Unexpected automatic activation");
    const raw = await RawSocket.ready(home.daemon);
    const start = {
      ...ack,
      workspaceId: remote.workspaceId,
      grant: draft.grant,
      offer: "pi",
      access: "supervised",
      prompt: "visible",
    } as const;
    try {
      for (const [method, params] of [
        ["handoffs.inbox", {}],
        ["handoffs.open", ack],
        ["handoffs.start", start],
        ["handoffs.dismiss", { ...ack, grant: draft.grant }],
      ] as const) {
        const result = await raw.request("workspace.call", {
          workspaceId: remote.workspaceId,
          method: "kernel",
          params: { method, params },
        });
        expect(result).toMatchObject({ ok: false, error: { code: "unauthorized" } });
        expect(JSON.stringify(result)).not.toContain(input.prompt);
      }
    } finally {
      raw.close();
    }
    expect((await right.call("threads.list", {})).threads).toHaveLength(0);
    const fresh = await right.call("handoffs.start", start);
    expect(fresh.approvalMode).toBe("always-ask");
    expect(fresh.harness).toBeUndefined();
    const here = { workspaceId: remote.workspaceId, threadId: fresh.id };
    const back = (await right.call("handoffs.list", here)).targets[0];
    if (!back) throw new Error("No way home");
    const reverse = await right.call("handoffs.send", {
      ...here,
      id: crypto.randomUUID(),
      offer: back.offer,
      prompt: "on the way back",
    });
    expect(await left.call("handoffs.open", reverse)).toMatchObject({
      kind: "draft",
      workspaceId,
      prompt: "on the way back",
      node: "Home",
    });
    expect((await left.call("threads.list", {})).threads).toHaveLength(1);
    for (let n = 0; n < 8; n++) await left.call("handoffs.send", { ...input, id: crypto.randomUUID() });
    await expect(left.call("handoffs.send", { ...input, id: crypto.randomUUID() })).rejects.toThrow(/confirm/);
    expect(await readInbox()).toHaveLength(8);
  } finally {
    bridge.stop(true);
    left.close();
    right.close();
    await Promise.all([work.stop(), home.stop()]);
    removeDir(work);
    removeDir(home);
  }
});

// spec: PRT-654, DMN-1799, DMN-1800, DMN-1801
test("wrong project, stale pairing and expiry prevent delivery or acceptance without granting a remote session", async () => {
  const clock = new ManualClock(Date.now());
  const a = configured(),
    b = configured();
  const work = await a.launch();
  const home = await testDaemon({ configDir: b.paths.dir, clock }, b.paths);
  const left = client(work.daemon),
    right = client(home.daemon);
  try {
    const { workspaceId, other, profiles } = await project(left);
    const from = profiles[0];
    if (!from) throw new Error("The local account is missing");
    const { id: threadId } = await left.call("harnesses.create", { workspaceId, offer: from.offer, access: "full" });
    const rules = pair(work, home);
    const query = { workspaceId, threadId };
    const target = (await left.call("handoffs.list", query)).targets[0];
    if (!target) throw new Error("Missing paired computer");
    const id = crypto.randomUUID();
    const send = { ...query, id, offer: target.offer, prompt: "note" };
    const pending = async () => (await right.call("handoffs.inbox", {})).pending;
    const raw = await RawSocket.ready(work.daemon);
    try {
      for (const bad of [
        { workspaceId: other },
        { threadId: "unknown" },
        { origin: origin(home) },
        { prompt: "x".repeat(65537) },
        { prompt: "" },
        { id: "bad" },
        { offer: "pi" },
        { images: [] },
      ])
        expect(await raw.request("handoffs.send", { ...send, ...bad })).toMatchObject({ ok: false });
    } finally {
      raw.close();
    }
    expect(await pending()).toHaveLength(0);
    const { rule, write } = rules.work;
    for (const invalid of [
      { ...rule, origin: "http://unknown.invalid" },
      { ...rule, token: "weak" },
      { ...rule, login: "person" },
    ]) {
      write(invalid);
      await expect(left.call("handoffs.list", query)).rejects.toThrow(/handoffs.json/);
    }
    for (const duplicate of [
      { ...rule, project: "other" },
      { ...rule, token: randomBytes(32).toString("hex") },
    ]) {
      write(rule, duplicate);
      await expect(left.call("handoffs.list", query)).rejects.toThrow(/handoffs.json/);
    }
    write(rule);
    chmodSync(path(work), 0o644);
    await expect(left.call("handoffs.list", query)).rejects.toThrow(/handoffs.json/);
    chmodSync(path(work), 0o600);
    write({ ...rule, project: "new" });
    await expect(left.call("handoffs.send", send)).rejects.toThrow(/changed|unavailable/);
    write(rule);
    rules.home.write({ ...rules.home.rule, project: "wrong" });
    await expect(left.call("handoffs.send", send)).rejects.toThrow(/confirm/);
    expect(await pending()).toHaveLength(0);
    rules.home.write(rules.home.rule);
    await expect(right.call("handoffs.open", { id })).rejects.toThrow(/no longer available/);
    // Keep the correct pairing and vary one routing field at a time.
    const link = paired(work.dir)[0];
    if (!link) throw new Error("Missing pairing for the test project");
    for (const change of [{ from: "Other" }, { to: "Other" }, { project: "other" }]) {
      const response = await fetch(origin(home) + pathName, {
        method: "POST",
        headers: { authorization: `Bearer ${link.outgoing}`, "content-type": "application/json" },
        body: JSON.stringify({
          version: 1,
          id,
          from: "Work",
          to: "Home",
          project: "atlas",
          prompt: send.prompt,
          ...change,
        }),
      });
      await response.arrayBuffer();
      expect(response.status).toBe(403);
      expect(await pending()).toHaveLength(0);
    }
    await left.call("handoffs.send", send);
    const draft = await right.call("handoffs.open", { id });
    if (draft.kind !== "draft") throw new Error("Missing note");
    const accept = {
      id,
      grant: draft.grant,
      workspaceId: draft.workspaceId,
      offer: "pi",
      access: "supervised",
      prompt: "approved",
    } as const;
    rules.home.write();
    await expect(right.call("handoffs.open", { id })).rejects.toThrow();
    await expect(right.call("handoffs.start", accept)).rejects.toThrow();
    rules.home.write(rules.home.rule);
    expect(await pending()).toHaveLength(1);
    await right.call("handoffs.dismiss", { id, grant: draft.grant });
    await expect(right.call("handoffs.open", { id })).rejects.toThrow(/no longer available/);
    await left.call("handoffs.send", send);
    expect(await pending()).toHaveLength(0);
    await expect(right.call("handoffs.start", accept)).rejects.toThrow();
    const expiring = await left.call("handoffs.send", { ...send, id: crypto.randomUUID() });
    expect(await pending()).toHaveLength(1);
    clock.advance(24 * 60 * 60 * 1000);
    expect(await pending()).toHaveLength(0);
    await expect(right.call("handoffs.open", expiring)).rejects.toThrow();
    expect((await right.call("threads.list", {})).threads).toHaveLength(0);
  } finally {
    left.close();
    right.close();
    await Promise.all([work.stop(), home.stop()]);
    removeDir(work);
    removeDir(home);
  }
});

// spec: DMN-1799, DMN-1803
test("a full sender makes no seventeenth request and rechecks the pairing before reporting delivery", async () => {
  const a = configured();
  const work = await testDaemon({ configDir: a.paths.dir }, a.paths);
  const c = client(work.daemon);
  const full = Promise.withResolvers<void>(),
    resume = Promise.withResolvers<void>();
  const request = decode.struct({ id: HandoffId });
  let visits = 0;
  const peer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const { id } = request(await req.json());
      if (++visits === 16) full.resolve();
      if (visits <= 16) await resume.promise;
      return Response.json({ version: 1, id });
    },
  });
  try {
    const { workspaceId, other } = await project(c);
    const rule = {
      project: "atlas",
      workspace: work.workspaces[0],
      node: "Home",
      origin: peer.url.origin,
      token: randomBytes(32).toString("hex"),
    };
    const connect = () =>
      writeFileSync(path(work), JSON.stringify({ version: 1, node: "Work", links: [rule] }), { mode: 0o600 });
    connect();
    const chat = async (id: string) => {
      const thread = await c.call("threads.create", { workspace: { id }, prompt: "notes" });
      return { workspaceId: id, threadId: thread.id };
    };
    expect((await c.call("handoffs.list", await chat(other))).targets).toHaveLength(0);
    const source = await chat(workspaceId);
    const [target] = (await c.call("handoffs.list", source)).targets;
    if (!target) throw new Error("Missing test peer for the paired project");
    const send = () =>
      c.call("handoffs.send", { ...source, id: crypto.randomUUID(), offer: target.offer, prompt: "note" });
    const sending = Promise.allSettled(Array.from({ length: 16 }, send));
    await within("sixteen pending deliveries", full.promise);
    await expect(send()).rejects.toThrow(/Too many handoffs/);
    expect(visits).toBe(16);
    unlinkSync(path(work));
    resume.resolve();
    for (const result of await sending) {
      if (result.status === "fulfilled")
        throw new Error("Delivery was reported as linked after the pairing was removed");
      expect(result.reason).toMatchObject({ message: expect.stringContaining("received the draft") });
    }
    expect((await c.call("handoffs.list", source)).links).toHaveLength(0);
    connect();
    await send();
    expect(visits).toBe(17);
  } finally {
    resume.resolve();
    peer.stop(true);
    c.close();
    await work.stop();
    removeDir(work);
  }
});
