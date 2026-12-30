// Native conversation through the daemon, its WebSocket and real worker supervision (PRT-639, DMN-1735).
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { INDEX_TOPIC, threadTopic } from "@omfp/protocol";
import { CallError, effectUnknown } from "../../../client/src/index.ts";
import { configured } from "./profiles.ts";
import { client, RawSocket, removeDir, until } from "./support.ts";

// spec: DMN-2115, DMN-2116, DMN-2119, DMN-1731, DMN-1734, DMN-1776
test("a long Codex turn settles its journal and accepts Status? on the same thread after restart", async () => {
  const f = configured();
  f.write([f.codex]);
  let t = await f.launch();
  let c = client(t.daemon);
  try {
    const workspaceId = (await c.call("workspaces.list", {})).workspaces[0]?.id;
    if (!workspaceId) throw new Error("The long turn requires a test workspace.");
    const [profile] = (await c.call("harnesses.list", { workspaceId })).profiles;
    if (!profile) throw new Error("The test workspace must offer Codex.");
    const { id: threadId } = await c.call("harnesses.create", {
      workspaceId,
      offer: profile.offer,
      access: "full",
      prompt: "long tools",
    });
    c.subscribe(threadTopic(threadId));
    await until(
      c,
      "the long tool sequence",
      (m) => {
        const state = m.thread(threadId)?.state;
        return !!state?.settled && state.transcript.length > 1;
      },
      // More than 16,600 durable journal writes on disk. Keep the real worker heartbeat throughout.
      180_000,
    );
    const live = c.model.thread(threadId)?.state;
    if (!live) throw new Error("The live conversation must still be available after settlement.");
    expect(live.tools.length).toBe(8301);
    expect(live.transcript.at(-1)?.message.content).toEqual([{ type: "text", text: "finished" }]);
    c.close();
    await t.stop();
    // Expand an opaque field in the test journal past the aggregate worker-event budget.
    // Each individual message still fits. Both cold hydration and worker startup must succeed.
    {
      using db = new Database(join(t.dataDir, "threads", threadId, "sessions", "native.sqlite"));
      db.query("UPDATE messages SET message=json_set(message, '$.extra', json(?)) WHERE seq<=1024").run(
        JSON.stringify(Array(1024).fill(0)),
      );
    }
    t = await f.launch();
    c = client(t.daemon);
    c.subscribe(threadTopic(threadId));
    await until(c, "cold history", (m) => !!m.thread(threadId)?.state.session);
    const cold = c.model.thread(threadId)?.state;
    if (!cold) throw new Error("The reopened conversation lost its transcript.");
    expect(cold.transcript.length).toBe(live.transcript.length);
    expect(cold.transcript.filter((entry) => entry.message.role === "toolResult").length).toBe(8301);
    expect(cold.session?.session_id).toBe("thread-native");
    expect(cold.transcript.at(-1)?.message.content).toEqual([{ type: "text", text: "finished" }]);
    await c.call("thread.prompt", { threadId, text: "Status?" });
    await until(c, "same-thread follow-up", (m) => {
      const state = m.thread(threadId)?.state;
      return !!state?.settled && state.transcript.length > cold.transcript.length;
    });
    const next = c.model.thread(threadId)?.state;
    expect(next?.session?.session_id).toBe(cold.session?.session_id);
    expect(next?.transcript.at(-1)?.message.content).toEqual([{ type: "text", text: "reply Status?" }]);
  } finally {
    c.close();
    await t.stop();
    removeDir(t);
  }
}, 210_000);

// spec: DMN-1783, PRT-652
test("only the chosen workspace suggests unattended swarms and the suggestion changes no grants", async () => {
  const f = configured();
  const t = await f.launch();
  const c = client(t.daemon);
  try {
    const [work, other] = (await c.call("workspaces.list", {})).workspaces;
    if (!work || !other) throw new Error("The access test requires two workspaces.");
    const read = () => c.call("harnesses.list", { workspaceId: work.id });
    const supervised = { ...f.claude, access: "supervised" };
    f.write([supervised]);
    const original = await read();
    const set = (paths: readonly string[]) =>
      writeFileSync(
        join(t.dir, "harnesses.json"),
        JSON.stringify({
          version: 1,
          node: "local",
          profiles: [supervised],
          defaultFullSwarmsIn: paths,
        }),
      );
    set([join(t.dir, "alpha")]);
    const suggested = await read();
    expect(suggested).toEqual({ ...original, defaultSwarmAccess: "full" });
    expect(await c.call("harnesses.list", { workspaceId: other.id })).toEqual({ profiles: [] });
    const offer = original.profiles[0]?.offer;
    if (!offer) throw new Error("The supervised account must remain available.");
    await expect(c.call("harnesses.create", { workspaceId: work.id, offer, access: "full" })).rejects.toMatchObject({
      failure: { error: { code: "conflict" } },
    });
    expect((await c.call("threads.list", {})).threads).toEqual([]);
    set([t.dir]);
    expect(await read()).toEqual(original);
    set([]);
    expect(await read()).toEqual(original);
    set(["alpha"]);
    await expect(read()).rejects.toMatchObject({ failure: { error: { code: "conflict" } } });
  } finally {
    c.close();
    await t.stop();
    removeDir(t);
  }
});

// spec: PRT-730
test("the catalog names the offer a new chat starts on, only when the owner set an order", async () => {
  const f = configured();
  const t = await f.launch();
  const c = client(t.daemon);
  try {
    const [work] = (await c.call("workspaces.list", {})).workspaces;
    if (!work) throw new Error("Missing test workspace");
    const read = () => c.call("harnesses.list", { workspaceId: work.id });
    expect(await read()).not.toHaveProperty("defaultOffer");
    writeFileSync(
      join(t.dir, "harnesses.json"),
      JSON.stringify({ version: 1, node: "local", profiles: [f.claude, f.codex], prefer: ["Home"] }),
    );
    const { profiles, defaultOffer } = await read();
    expect(profiles.map((p) => p.identity.id)).toEqual(["Home", "Work"]);
    expect(defaultOffer).toBe(profiles[0]?.offer as string);
  } finally {
    c.close();
    await t.stop();
    removeDir(t);
  }
});

// spec: PRT-639, DMN-1735, DMN-1776, PRT-656, DMN-1796
test.each([
  ["claude", "resumed"],
  ["codex", "reply follow"],
  ["antigravity", "resume reply"],
] as const)(
  "%s starts and resumes a thread without a Pi worker, including cold reads",
  async (kind, answer) => {
    const f = configured();
    if (kind === "antigravity") f.write([f.claude, f.antigravity]);
    let t = await f.launch();
    let c = client(t.daemon);
    try {
      const [first, second] = (await c.call("workspaces.list", {})).workspaces;
      if (!first || !second) throw new Error("Missing test workspaces");
      const workspaceId = first.id;
      expect((await c.call("harnesses.list", { workspaceId: second.id })).profiles).toEqual([]);
      const { profiles } = await c.call("harnesses.list", { workspaceId });
      expect(profiles).toHaveLength(2);
      expect(JSON.stringify(profiles)).not.toContain(t.dir);
      const profile = profiles.find((p) => p.identity.kind === kind);
      if (!profile) throw new Error("Missing approved profile");
      const saved = await c.call("harnesses.create", {
        workspaceId,
        offer: profile.offer,
        access: "full",
        prompt: "native-agent",
      });
      expect(saved.harness).toEqual(profile.identity);
      expect(saved.agentMethods).toEqual([
        "thread.models",
        "thread.set_model",
        "thread.thinking_levels",
        "thread.set_thinking",
        "thread.queue.remove",
        "thread.queue.promote",
        ...(kind === "codex" ? ["thread.steer"] : []),
      ]);
      const threadId = saved.id;
      c.subscribe(threadTopic(threadId));
      await until(c, "initial native reply", (m) => {
        const state = m.thread(threadId)?.state;
        return !!state?.settled && state.transcript.length >= 2;
      });
      const live = c.model.thread(threadId)?.state;
      const transcript = live?.transcript.map((t) => t.message);
      const name = { codex: "codex.spawnAgent", claude: "claude.Agent", antigravity: "antigravity.read" }[kind];
      const call = live?.tools[0]?.tool_call_id;
      expect(live?.tools).toHaveLength(1);
      expect(call).toBeTruthy();
      expect(transcript).toMatchObject([
        { role: "user" },
        { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: call, name }] },
        { role: "toolResult", toolCallId: call, toolName: name, isError: false },
        { role: "assistant", content: [{ type: "text", text: "started" }] },
      ]);
      expect(JSON.stringify(live)).not.toContain("private-");
      expect((await c.call("threads.list", {})).threads).toHaveLength(1);
      const id = live?.session?.session_id;
      expect(id).toBeTruthy();
      c.close();
      await t.stop();
      t = await f.launch();
      c = client(t.daemon);
      c.subscribe(INDEX_TOPIC);
      c.subscribe(threadTopic(threadId));
      await until(
        c,
        "native history without launch",
        (m) => m.index.threads.has(threadId) && m.thread(threadId)?.state.transcript.length === 4,
      );
      expect(c.model.thread(threadId)?.state.transcript.map((t) => t.message)).toEqual(transcript);
      expect(c.model.index.threads.get(threadId)?.harness).toEqual(profile.identity);
      expect(c.model.thread(threadId)?.state.session?.session_id).toBe(id);
      await expect(c.call("thread.tree", { threadId })).rejects.toThrow(/does not offer/);
      await expect(c.call("thread.queue.promote", { threadId, message: "stale" })).rejects.toMatchObject({
        failure: { error: { code: "conflict" } },
      });
      expect(c.model.index.threads.get(threadId)?.process.state).toBe("stopped");
      await expect(c.call("threads.fork", { threadId })).rejects.toThrow(/native/);
      await expect(c.call("threads.update", { threadId, approvalMode: "write" })).rejects.toThrow(/profile/);
      await c.call("thread.prompt", { threadId, text: "follow" });
      await until(
        c,
        "native follow-up",
        (m) =>
          m.thread(threadId)?.state.transcript.length === (kind === "codex" ? 8 : 6) &&
          m.thread(threadId)?.state.settled === true,
      );
      expect(JSON.stringify(c.model.thread(threadId)?.state.transcript.at(-1))).toContain(answer);
      expect(c.model.thread(threadId)?.state.session?.session_id).toBe(id);
      f.write([]);
      await expect(c.call("thread.prompt", { threadId, text: "revoked" })).rejects.toThrow(/original/);
      expect(c.model.thread(threadId)?.state.transcript.length).toBe(kind === "codex" ? 8 : 6);
    } finally {
      c.close();
      await t.stop();
      removeDir(t);
    }
  },
  20000,
);

// spec: PRT-635, PRT-658, DMN-1824, DMN-1734
test("a new prompt blocked by an earlier lost turn stays unsent, even after the daemon reopens the journal", async () => {
  const f = configured();
  let t = await f.launch();
  let c = client(t.daemon);
  try {
    const [work] = (await c.call("workspaces.list", {})).workspaces;
    if (!work) throw new Error("Missing test workspace for native recovery.");
    const workspaceId = work.id;
    const profile = (await c.call("harnesses.list", { workspaceId })).profiles.find((p) => p.identity.kind === "codex");
    if (!profile) throw new Error("Missing test Codex profile for native recovery.");
    const { id: threadId } = await c.call("harnesses.create", {
      workspaceId,
      offer: profile.offer,
      access: "full",
      prompt: "lost",
    });
    c.subscribe(threadTopic(threadId));
    await until(c, "original terminal error", (m) => {
      const state = m.thread(threadId)?.state;
      const tail = state?.transcript.at(-1)?.message;
      return state?.settled === true && tail?.role === "assistant" && tail.stopReason === "error";
    });
    const original = c.model.thread(threadId)?.state.transcript;
    if (!original?.length) throw new Error("Missing the initial lost turn in the client history.");
    const blocked = async () => {
      const error: unknown = await c
        .call("thread.prompt", { threadId, text: "do not replay" })
        .catch((error: unknown) => error);
      if (!(error instanceof CallError) || error.failure.kind !== "daemon")
        throw new Error("Expected the daemon to refuse this draft.");
      expect(effectUnknown(error.failure)).toBe(false);
      expect(error.failure.error.details).toMatchObject({ previousEffect: "unknown" });
      expect(error.message).toMatch(/previous.*uncertain.*[Cc]heck/);
      const state = await c.call("thread.state", { threadId });
      expect(state).toMatchObject({ transcript: original.map(({ message }) => ({ message })) });
      expect(JSON.stringify(state)).not.toContain("do not replay");
    };
    await blocked();
    c.close();
    await t.stop();
    t = await f.launch();
    c = client(t.daemon);
    await blocked();
  } finally {
    c.close();
    await t.stop();
    removeDir(t);
  }
}, 20_000);

// spec: DMN-1817, DMN-1733, DMN-1734
test.each(["claude", "codex", "antigravity"] as const)(
  "%s keeps its original session and history when the owner adds OMFP tools, revokes them or rolls back",
  async (kind) => {
    const f = configured();
    const pure = f[kind];
    f.write([pure]);
    let t = await f.launch();
    let c = client(t.daemon);
    try {
      const workspaceId = (await c.call("workspaces.list", {})).workspaces[0]?.id ?? "";
      const profile = (await c.call("harnesses.list", { workspaceId })).profiles[0];
      if (!profile) throw new Error("Missing pure profile");
      const { id } = await c.call("harnesses.create", {
        workspaceId,
        offer: profile.offer,
        access: "full",
        prompt: "native-agent",
      });
      const state = () => c.model.thread(id)?.state;
      const restart = async (replacement: unknown) => {
        c.close();
        await t.stop();
        f.write([replacement]);
        t = await f.launch();
        c = client(t.daemon);
        c.subscribe(threadTopic(id));
        await until(c, "restored history", () => !!state()?.transcript.length);
        return (await c.call("threads.list", {})).threads.find((r) => r.id === id)?.harness;
      };
      c.subscribe(threadTopic(id));
      await until(c, "initial native receipt", () => !!state()?.settled && state()?.transcript.length === 4);
      const original = state()?.session?.session_id;
      expect(original).toBeTruthy();
      const upgrade = { ...pure, tools: undefined, includeNativeChats: true };
      const send = (text: string) => c.call("thread.prompt", { threadId: id, text });
      expect(await restart({ ...upgrade, access: "supervised" })).toEqual(profile.identity);
      await expect(send("no access change")).rejects.toThrow(/original/);
      expect(await restart(upgrade)).toEqual({ ...profile.identity, tools: "omfp" });
      await send("tool:palette");
      await until(
        c,
        "saved palette edit",
        () => !!state()?.settled && JSON.stringify(state()?.transcript.at(-1)).includes("palette edited"),
      );
      expect(state()?.session?.session_id).toBe(original);
      expect((await c.call("palette.list", { workspaceId })).actions[0]?.id).toBe("focus");
      f.write([{ ...upgrade, includeNativeChats: false }]);
      await expect(send("revoked")).rejects.toThrow(/original/);
      expect(await restart(pure)).toEqual(profile.identity);
      expect(state()?.session?.session_id).toBe(original);
      expect(JSON.stringify(state()?.transcript.at(-1))).toContain("palette edited");
      await send("follow");
      await until(
        c,
        "original profile resumed",
        () => !!state()?.settled && !JSON.stringify(state()?.transcript.at(-1)).includes("palette edited"),
      );
      expect(state()?.session?.session_id).toBe(original);
    } finally {
      c.close();
      await t.stop();
      removeDir(t);
    }
  },
  30000,
);

// spec: DMN-1068, DMN-1251, DMN-1772, PRT-649
test.each(["claude", "codex"])(
  "a %s turn keeps queued images with the first matching draft across promotion and removal",
  async (kind) => {
    const f = configured();
    const t = await f.launch();
    const c = client(t.daemon);
    try {
      const workspaceId = (await c.call("workspaces.list", {})).workspaces[0]?.id;
      if (!workspaceId) throw new Error("Missing test workspace");
      const profile = (await c.call("harnesses.list", { workspaceId })).profiles.find((p) => p.identity.kind === kind);
      if (!profile) throw new Error("Missing native profile");
      const { id: threadId } = await c.call("harnesses.create", {
        workspaceId,
        offer: profile.offer,
        access: "full",
        prompt: kind === "codex" ? "hang" : "wait",
      });
      c.subscribe(threadTopic(threadId));
      await until(c, "a running native turn", (m) => m.thread(threadId)?.state.settled === false);
      const image = { type: "image", mimeType: "image/png", data: "AAA=" } as const;
      const duplicate = { threadId, text: "same" };
      await c.call("thread.follow_up", { ...duplicate, images: [image] });
      await c.call("thread.follow_up", duplicate);
      const steering = kind === "codex";
      const issued = { threadId, text: "early" };
      if (!steering)
        await expect(c.call("thread.steer", { ...issued, onlyWhileRunning: true })).rejects.toMatchObject({
          failure: { error: { code: "unsupported" } },
        });
      await c.call("thread.prompt", { ...issued, behavior: "steer" });
      const state = await c.call("thread.state", { threadId });
      expect(JSON.stringify(state)).toContain("early");
      if (steering) expect(state).toMatchObject({ queue: { steering: [] }, settled: false });
      else expect(state).toMatchObject({ queue: { steering: ["early"] }, settled: false });
      await c.call("thread.follow_up", { threadId, text: "last" });
      expect(await c.call("thread.queue.promote", { threadId, message: "same" })).toEqual({ promoted: true });
      expect(await c.call("thread.queue.remove", { threadId, message: "same" })).toEqual({ removed: true });
      await expect(c.call("thread.queue.remove", { threadId, message: "same" })).rejects.toMatchObject({
        failure: { kind: "daemon", error: { code: "not_found" } },
      });
      await until(c, "the edited queue", (m) => {
        const queue = m.thread(threadId)?.state.queue;
        return queue?.steering.join(",") === (steering ? "same" : "early,same") && queue.follow_up.join(",") === "last";
      });
      expect(await c.call("thread.abort", { threadId })).toEqual({
        steering: [...(steering ? [] : [{ text: "early" }]), { text: "same", images: [image] }],
        followUp: [{ text: "last" }],
      });
      expect(await c.call("thread.abort", { threadId })).toEqual({ steering: [], followUp: [] });
    } finally {
      c.close();
      await t.stop();
      removeDir(t);
    }
  },
  20000,
);

// spec: PRT-639, DMN-1735
test("a raw client cannot invent an offer, widen access or reuse an offer for a replacement profile", async () => {
  const f = configured();
  const t = await f.launch();
  const c = client(t.daemon);
  const socket = await RawSocket.ready(t.daemon);
  try {
    const [first] = (await c.call("workspaces.list", {})).workspaces;
    if (!first) throw new Error("Missing workspace");
    const workspaceId = first.id;
    const [choice] = (await c.call("harnesses.list", { workspaceId })).profiles;
    if (!choice) throw new Error("Missing approved account");
    const request = { workspaceId, offer: choice.offer, access: "full" };
    for (const invalid of [
      { ...request, offer: "fake" },
      { ...request, access: "supervised" },
      { ...request, access: undefined },
      { ...request, prompt: [] },
      { ...request, images: "invalid" },
      { ...request, command: ["/tmp/other"] },
    ])
      expect(await socket.request("harnesses.create", invalid)).toMatchObject({ ok: false });
    f.write([{ ...f.claude, account: "replacement" }]);
    expect(await socket.request("harnesses.create", request)).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect((await c.call("threads.list", {})).threads).toEqual([]);
  } finally {
    socket.close();
    c.close();
    await t.stop();
    removeDir(t);
  }
});

// spec: DMN-1794
test.each(["claude", "codex"] as const)(
  "%s checks the current profile and sign-in before answering a pending approval",
  async (kind) => {
    for (const change of ["revoke", "switch", "refuse", "confirm"] as const) {
      const f = configured();
      const profile =
        kind === "claude"
          ? { ...f.claude, model: change === "switch" ? "switch-on-approval" : "normal" }
          : { ...f.codex, command: change === "switch" ? [...f.codex.command, "switch-on-approval"] : f.codex.command };
      f.write([{ ...profile, access: "supervised" }]);
      const t = await f.launch();
      const c = client(t.daemon);
      try {
        const workspaceId = (await c.call("workspaces.list", {})).workspaces[0]?.id ?? "";
        const [seat] = (await c.call("harnesses.list", { workspaceId })).profiles;
        if (!seat) throw new Error("The approval test needs a supervised profile. None was offered.");
        const { id } = await c.call("harnesses.create", {
          workspaceId,
          offer: seat.offer,
          access: "supervised",
          prompt: kind === "codex" ? "approve" : "permission",
        });
        c.subscribe(threadTopic(id));
        await until(c, "a native permission question", (m) => m.thread(id)?.state.interactions.length === 1);
        const interactionId = c.model.thread(id)?.state.interactions[0]?.id ?? "";
        if (change === "revoke" || change === "refuse") f.write([]);
        const answer = () =>
          c.call("interaction.respond", { threadId: id, interactionId, response: { confirmed: change !== "refuse" } });
        if (change === "revoke" || change === "switch") {
          await expect(answer()).rejects.toMatchObject({
            failure: {
              error: {
                code: change === "revoke" ? "conflict" : "unauthorized",
                message: expect.stringContaining("approval"),
              },
            },
          });
        } else await answer();
        await until(c, "the native tool's decision", (m) => m.thread(id)?.state.settled === true);
        expect(c.model.thread(id)?.state.interactions).toEqual([]);
        const expected =
          kind === "claude" ? (change === "confirm" ? "allow" : "deny") : change === "confirm" ? "accept" : "decline";
        expect(c.model.thread(id)?.state.transcript.at(-1), change).toMatchObject({
          message: { role: "assistant", content: [{ type: "text", text: expected }] },
        });
        await expect(answer()).rejects.toMatchObject({ failure: { error: { code: "already_resolved" } } });
      } finally {
        c.close();
        await t.stop();
        removeDir(t);
      }
    }
  },
  40000,
);

// spec: DMN-1738, DMN-1814
test.each(["codex", "claude", "antigravity"] as const)(
  "a live %s turn installs a board, calls a new tool and follows up without losing its session",
  async (kind) => {
    const f = configured();
    f.write([{ ...f[kind], tools: "omfp" }]);
    const t = await f.launch();
    const c = client(t.daemon);
    try {
      const workspaceId = (await c.call("workspaces.list", {})).workspaces[0]?.id ?? "";
      const [profile] = (await c.call("harnesses.list", { workspaceId })).profiles;
      if (!profile) throw new Error("No programmable profile");
      const { id } = await c.call("harnesses.create", {
        workspaceId,
        offer: profile.offer,
        access: "full",
        prompt: "tool:edit",
      });
      c.subscribe(threadTopic(id));
      await until(
        c,
        "a settled install",
        (m) => m.thread(id)?.state.transcript.length === 2 && m.thread(id)?.state.settled === true,
      );
      const state = () => c.model.thread(id)?.state;
      expect(JSON.stringify(state()?.transcript.at(-1))).toContain(`fresh for ${id}`);
      const sessionId = state()?.session?.session_id;
      expect(await c.call("workspace.call", { workspaceId, method: "board" })).toBe("ready");
      await c.call("thread.prompt", { threadId: id, text: "tool:review" });
      await until(
        c,
        "a settled review",
        (m) => m.thread(id)?.state.transcript.length === 4 && m.thread(id)?.state.settled === true,
      );
      expect(state()?.session?.session_id).toBe(sessionId);
      expect(JSON.stringify(state()?.transcript.at(-1))).toContain(`tested for ${id}`);
      await c.call("thread.prompt", {
        threadId: id,
        text: 'tool:ctx.methods.define("board",()=> "partial"); throw new Error("not ready");',
      });
      await until(
        c,
        "a rejected replacement",
        (m) => m.thread(id)?.state.transcript.length === 6 && m.thread(id)?.state.settled === true,
      );
      expect(JSON.stringify(state()?.transcript.at(-1))).toContain("declined");
      expect(await c.call("workspace.call", { workspaceId, method: "board" })).toBe("ready");
    } finally {
      c.close();
      await t.stop();
      removeDir(t);
    }
  },
  20000,
);

// spec: AGT-550, DMN-1738
test.each(["codex", "claude", "antigravity"] as const)(
  "%s uses the active MCP tool catalog to change only its own palette",
  async (kind) => {
    const f = configured();
    f.write([{ ...f[kind], tools: "omfp" }]);
    const t = await f.launch();
    const c = client(t.daemon);
    try {
      const workspaceId = (await c.call("workspaces.list", {})).workspaces[0]?.id ?? "";
      const [profile] = (await c.call("harnesses.list", { workspaceId })).profiles;
      if (!profile) throw new Error("Missing OMFP profile for the palette test");
      const { id } = await c.call("harnesses.create", {
        workspaceId,
        offer: profile.offer,
        access: "full",
        prompt: "tool:palette",
      });
      c.subscribe(threadTopic(id));
      await until(
        c,
        "a settled palette edit",
        (m) => m.thread(id)?.state.transcript.length === 2 && m.thread(id)?.state.settled === true,
      );
      expect(JSON.stringify(c.model.thread(id)?.state.transcript.at(-1))).toContain("palette edited");
      expect((await c.call("palette.list", { workspaceId })).actions).toEqual([
        { id: "focus", title: "Focus view", command: "view.focus", shortcuts: [{ mode: "normal", keys: "Space z f" }] },
      ]);
    } finally {
      c.close();
      await t.stop();
      removeDir(t);
    }
  },
  20000,
);

// spec: DMN-1738
test("a supervised install asks before applying and cannot spend an approval after revocation", async () => {
  const f = configured();
  f.write([{ ...f.claude, access: "supervised", tools: "omfp" }]);
  const t = await f.launch();
  const c = client(t.daemon);
  try {
    const workspaceId = (await c.call("workspaces.list", {})).workspaces[0]?.id ?? "";
    const [profile] = (await c.call("harnesses.list", { workspaceId })).profiles;
    if (!profile) throw new Error("No supervised profile");
    const { id } = await c.call("harnesses.create", {
      workspaceId,
      offer: profile.offer,
      access: "supervised",
      prompt: "tool:edit",
    });
    c.subscribe(threadTopic(id));
    await until(c, "a question", (m) => m.thread(id)?.state.interactions.length === 1);
    const interactionId = c.model.thread(id)?.state.interactions[0]?.id ?? "";
    f.write([]);
    await c.call("interaction.respond", { threadId: id, interactionId, response: { confirmed: true } });
    await until(c, "the denied tool", (m) => m.thread(id)?.state.settled === true);
    expect(JSON.stringify(c.model.thread(id)?.state.transcript.at(-1))).toContain("declined");
    await expect(c.call("workspace.call", { workspaceId, method: "board" })).rejects.toThrow();
  } finally {
    c.close();
    await t.stop();
    removeDir(t);
  }
}, 20000);

// spec: DMN-1781, DMN-1782, DMN-211, PRT-753
test("a refused first native prompt returns the refusal and cleanup evidence and leaves no thread", async () => {
  const f = configured();
  f.write([{ ...f.claude, model: "paired" }]);
  const t = await f.launch();
  const c = client(t.daemon);
  try {
    const workspaceId = (await c.call("workspaces.list", {})).workspaces[0]?.id ?? "";
    const offer = (await c.call("harnesses.list", { workspaceId })).profiles[0]?.offer ?? "";
    const starts: string[] = [];
    c.subscribe(INDEX_TOPIC);
    await until(c, "the live index", (m) => m.topic(INDEX_TOPIC)?.sync.kind === "live");
    const failure: unknown = await c
      .call("harnesses.create", { workspaceId, offer, access: "full", prompt: "never accepted" }, (id) => {
        if (!c.model.index.threads.has(id)) starts.push(id);
      })
      .catch((e: unknown) => e);
    expect(starts).toEqual([expect.any(String)]);
    expect(c.model.index.threads.size).toBe(0);
    expect(failure).toMatchObject({
      failure: {
        kind: "daemon",
        error: {
          code: "thread_failed",
          message: expect.stringContaining("No prompt was sent"),
          details: { refusal: "unsupported", cleanup: [{ resource: "Claude", code: "unavailable" }] },
        },
      },
    });
    expect(JSON.stringify(failure)).not.toContain("private");
    expect((await c.call("threads.list", {})).threads).toEqual([]);
  } finally {
    c.close();
    await t.stop();
    removeDir(t);
  }
});

// spec: PRT-648, DMN-1769
test("a linked handoff starts a fresh session with chosen text only, and the original stays on its account", async () => {
  const f = configured();
  let t = await f.launch(true);
  let c = client(t.daemon);
  try {
    const [work, other] = (await c.call("workspaces.list", {})).workspaces;
    if (!work || !other) throw new Error("Missing test workspaces");
    const workspaceId = work.id;
    const profiles = (await c.call("harnesses.list", { workspaceId })).profiles;
    const from = profiles.find((p) => p.identity.kind === "claude");
    const to = profiles.find((p) => p.identity.kind === "codex");
    if (!from || !to) throw new Error("Missing user-selected profiles");
    const original = await c.call("harnesses.create", {
      workspaceId,
      offer: from.offer,
      access: "full",
      prompt: "private source text",
    });
    c.subscribe(threadTopic(original.id));
    await until(
      c,
      "initial turn",
      (m) => m.thread(original.id)?.state.transcript.length === 2 && m.thread(original.id)?.state.settled === true,
    );
    const request = {
      sourceThreadId: original.id,
      workspaceId,
      offer: to.offer,
      access: "full",
      prompt: "just this excerpt",
    } as const;
    const raw = await RawSocket.ready(t.daemon);
    try {
      for (const fields of [
        { workspaceId: other.id },
        { access: "supervised" },
        { access: undefined },
        { prompt: " " },
        { images: [] },
        { copyHistory: true },
        { sessionId: "made-up" },
      ]) {
        expect(await raw.request("harnesses.handoff", { ...request, ...fields })).toMatchObject({ ok: false });
      }
    } finally {
      raw.close();
    }
    expect((await c.call("threads.list", {})).threads).toHaveLength(1);
    const fresh = await c.call("harnesses.handoff", request);
    expect(fresh.id).not.toBe(original.id);
    expect(fresh.provenance.createdBy).toEqual({ kind: "user", handoffFrom: original.id });
    expect(fresh.harness).toEqual(to.identity);
    expect(fresh.title).toBe(request.prompt);
    expect(fresh.forkedFrom).toBeUndefined();
    expect(fresh.parentThreadId).toBeUndefined();
    c.subscribe(threadTopic(fresh.id));
    await until(
      c,
      "new native turn",
      (m) => m.thread(fresh.id)?.state.transcript.length === 4 && m.thread(fresh.id)?.state.settled === true,
    );
    const transcript = JSON.stringify(c.model.thread(fresh.id)?.state.transcript);
    expect(transcript).toContain(request.prompt);
    expect(transcript).not.toContain("private source text");
    expect(transcript).not.toContain(original.id);
    expect(JSON.stringify(c.model.thread(original.id)?.state.transcript)).not.toContain(request.prompt);
    const back = await c.call("harnesses.handoff", {
      ...request,
      sourceThreadId: fresh.id,
      offer: "pi",
      access: "supervised",
      prompt: "Continue in Pi",
    });
    expect(back.harness).toBeUndefined();
    expect(back.approvalMode).toBe("always-ask");
    expect(back.provenance.createdBy).toEqual({ kind: "user", handoffFrom: fresh.id });
    c.close();
    await t.stop();
    t = await f.launch(true);
    c = client(t.daemon);
    const restored = (await c.call("threads.list", {})).threads;
    expect(restored.find((thread) => thread.id === fresh.id)?.provenance.createdBy).toEqual(fresh.provenance.createdBy);
    expect(restored.find((thread) => thread.id === original.id)?.harness).toEqual(from.identity);
    await expect(c.call("harnesses.handoff", request)).rejects.toThrow(/account|profile/i);
  } finally {
    c.close();
    await t.stop();
    removeDir(t);
  }
}, 30000);

// spec: PRT-691, DMN-1921
test("a handoff with its chat gives the new agent every message and a private record deleted with the thread", async () => {
  const f = configured();
  const t = await f.launch(true);
  const c = client(t.daemon);
  try {
    const [work] = (await c.call("workspaces.list", {})).workspaces;
    if (!work) throw new Error("Missing test workspace");
    const workspaceId = work.id;
    const profiles = (await c.call("harnesses.list", { workspaceId })).profiles;
    const from = profiles.find((p) => p.identity.kind === "claude");
    const to = profiles.find((p) => p.identity.kind === "codex");
    if (!from || !to) throw new Error("Missing user-selected profiles");
    const original = await c.call("harnesses.create", {
      workspaceId,
      offer: from.offer,
      access: "full",
      prompt: "the first question",
    });
    c.subscribe(threadTopic(original.id));
    await until(
      c,
      "initial turn",
      (m) => m.thread(original.id)?.state.transcript.length === 2 && m.thread(original.id)?.state.settled === true,
    );
    const request = {
      sourceThreadId: original.id,
      workspaceId,
      offer: to.offer,
      access: "full",
      prompt: "carry on",
    } as const;
    const raw = await RawSocket.ready(t.daemon);
    try {
      expect(await raw.request("harnesses.handoff", { ...request, context: "everything" })).toMatchObject({
        ok: false,
      });
    } finally {
      raw.close();
    }
    const fresh = await c.call("harnesses.handoff", { ...request, context: "chat" });
    expect(fresh.title).toBe("carry on");
    c.subscribe(threadTopic(fresh.id));
    await until(c, "new turn", (m) => m.thread(fresh.id)?.state.settled === true);
    const said = JSON.stringify(c.model.thread(fresh.id)?.state.transcript[0]?.message);
    expect(said).toContain("carry on");
    expect(said).toContain("the first question");
    const record = /\/[^\s"\\]+handoff\.md/.exec(said)?.[0] ?? "";
    expect(record).toContain(fresh.id);
    expect(readFileSync(record, "utf8")).toContain("## User\n\nthe first question");
    expect(statSync(record).mode & 0o777).toBe(0o600);
    await c.call("threads.delete", { threadId: fresh.id });
    expect(existsSync(record)).toBe(false);
  } finally {
    c.close();
    await t.stop();
    removeDir(t);
  }
}, 30000);

// spec: DMN-1766
test.each(["claude", "codex"] as const)(
  "%s checks a shared email's exact organization again before sending",
  async (kind) => {
    const f = configured();
    f.write([
      {
        ...f[kind],
        organization: "Studio",
        model: "moved",
        ...(kind === "codex" && { command: [...f.codex.command, "moved"] }),
      },
    ]);
    const t = await f.launch();
    const c = client(t.daemon);
    try {
      const workspaceId = (await c.call("workspaces.list", {})).workspaces[0]?.id ?? "";
      const { profiles } = await c.call("harnesses.list", { workspaceId });
      expect(JSON.stringify(profiles)).not.toContain("Studio");
      const [profile] = profiles;
      if (!profile) throw new Error("Missing organizational profile");
      const { id } = await c.call("harnesses.create", { workspaceId, offer: profile.offer, access: "full" });
      c.subscribe(threadTopic(id));
      await expect(c.call("thread.prompt", { threadId: id, text: "keep this local" })).rejects.toThrow(/sign-in/);
      await until(
        c,
        "a running agent that refused a changed account",
        (m) => m.thread(id)?.state.process.state === "running",
      );
      expect(c.model.thread(id)?.state.transcript).toEqual([]);
    } finally {
      c.close();
      await t.stop();
      removeDir(t);
    }
  },
  20000,
);

// spec: DMN-1815
test.each(["claude", "codex"] as const)(
  "a helper can list OMFP tools while %s reports them disabled",
  async (kind) => {
    const f = configured();
    f.write([
      {
        ...f[kind],
        tools: "omfp",
        model: "disabled",
        ...(kind === "codex" && { command: [...f.codex.command, "disabled"] }),
      },
    ]);
    const t = await f.launch();
    const c = client(t.daemon);
    try {
      const workspaceId = (await c.call("workspaces.list", {})).workspaces[0]?.id ?? "";
      const [profile] = (await c.call("harnesses.list", { workspaceId })).profiles;
      if (!profile) throw new Error("Missing test profile");
      const { id } = await c.call("harnesses.create", { workspaceId, offer: profile.offer, access: "full" });
      c.subscribe(threadTopic(id));
      await expect(c.call("thread.prompt", { threadId: id, text: "tool:edit" })).rejects.toThrow(/OMFP tools/);
      expect(c.model.thread(id)?.state.transcript.length).toBe(0);
      await expect(c.call("workspace.call", { workspaceId, method: "board" })).rejects.toThrow();
    } finally {
      c.close();
      await t.stop();
      removeDir(t);
    }
  },
  20000,
);

// spec: DMN-1738
test("Full YOLO keeps a denied or protected OMFP call from waiting for a window", async () => {
  const f = configured();
  f.hooks();
  f.write([{ ...f.claude, tools: "omfp" }]);
  const t = await f.launch();
  const c = client(t.daemon);
  try {
    const workspaceId = (await c.call("workspaces.list", {})).workspaces[0]?.id ?? "";
    const [profile] = (await c.call("harnesses.list", { workspaceId })).profiles;
    if (!profile) throw new Error("Missing OMFP profile");
    const { id } = await c.call("harnesses.create", { workspaceId, offer: profile.offer, access: "full" });
    c.subscribe(threadTopic(id));
    for (const [index, name] of ["protected", "review"].entries()) {
      await c.call("thread.prompt", { threadId: id, text: `tool:ctx.methods.define("${name}",()=>true)` });
      await until(
        c,
        "a settled denial",
        (m) => m.thread(id)?.state.settled === true && m.thread(id)?.state.transcript.length === 2 * (index + 1),
      );
      expect(c.model.thread(id)?.state.interactions).toEqual([]);
      expect(JSON.stringify(c.model.thread(id)?.state.transcript.at(-1))).toContain("declined");
      await expect(c.call("workspace.call", { workspaceId, method: name })).rejects.toThrow();
    }
  } finally {
    c.close();
    await t.stop();
    removeDir(t);
  }
}, 20000);

// spec: AGT-552, DMN-1738
test.each(["codex", "claude", "antigravity"] as const)(
  "%s uses the active MCP tool catalog to change only its own workspace overlay",
  async (kind) => {
    const f = configured();
    f.write([{ ...f[kind], tools: "omfp" }]);
    const t = await f.launch();
    const c = client(t.daemon);
    try {
      const workspaceId = (await c.call("workspaces.list", {})).workspaces[0]?.id ?? "";
      const [profile] = (await c.call("harnesses.list", { workspaceId })).profiles;
      if (!profile) throw new Error("Missing OMFP profile for the palette test");
      const { id } = await c.call("harnesses.create", {
        workspaceId,
        offer: profile.offer,
        access: "full",
        prompt: "tool:overlay",
      });
      c.subscribe(threadTopic(id));
      await until(
        c,
        "a settled overlay edit",
        (m) => m.thread(id)?.state.transcript.length === 2 && m.thread(id)?.state.settled === true,
      );
      expect(JSON.stringify(c.model.thread(id)?.state.transcript.at(-1))).toContain("panel saved");
      const info = await c.call("overlay.inspect", { workspaceId });
      expect(info.history).toHaveLength(2);
      expect(info.selected).toMatchObject({ actor: { kind: "agent", threadId: id }, summary: "Track the queue" });
      expect(info.document.panels).toEqual([{ id: "queue", title: "Queue", rows: [{ label: "Ready", value: "3" }] }]);
    } finally {
      c.close();
      await t.stop();
      removeDir(t);
    }
  },
  20000,
);

// spec: DMN-2032
test.each([
  ["claude", "xhigh", "max", ["low", "medium", "high", "xhigh", "max"]],
  ["codex", "high", "xhigh", ["low", "medium", "high", "xhigh", "max"]],
  ["antigravity", "low", "xhigh", ["low", "medium", "high", "xhigh"]],
] as const)(
  "%s creates with thinkingLevel, switches live via thread.set_thinking, and preserves the level across restarts without cold starts",
  async (kind, initialLevel, nextLevel, expectedLevels) => {
    const f = configured();
    f.write([f[kind]]);
    let t = await f.launch();
    let c = client(t.daemon);
    try {
      const workspaceId = (await c.call("workspaces.list", {})).workspaces[0]?.id ?? "";
      const [profile] = (await c.call("harnesses.list", { workspaceId })).profiles;
      if (!profile) throw new Error("Missing profile");
      await expect(
        c.call("harnesses.create", {
          workspaceId,
          offer: profile.offer,
          access: "full",
          thinkingLevel: "invalid level!",
        }),
      ).rejects.toMatchObject({ failure: { error: { code: "bad_request" } } });

      const { id } = await c.call("harnesses.create", {
        workspaceId,
        offer: profile.offer,
        access: "full",
        thinkingLevel: initialLevel,
        prompt: "effort?",
      });
      c.subscribe(threadTopic(id));
      await until(
        c,
        "initial effort reply",
        (m) => m.thread(id)?.state.settled === true && m.thread(id)?.state.transcript.length === 2,
      );
      expect(JSON.stringify(c.model.thread(id)?.state.transcript.at(-1))).toContain(`effort=${initialLevel}`);
      expect(await c.call("thread.thinking_levels", { threadId: id })).toEqual({ levels: [...expectedLevels] });
      expect((await c.call("thread.state", { threadId: id })) as Record<string, unknown>).toMatchObject({
        thinkingLevel: initialLevel,
      });

      await c.call("thread.set_thinking", { threadId: id, level: nextLevel });
      expect((await c.call("thread.state", { threadId: id })) as Record<string, unknown>).toMatchObject({
        thinkingLevel: nextLevel,
      });
      await c.call("thread.prompt", { threadId: id, text: "effort?" });
      await until(
        c,
        "switched effort reply",
        (m) => m.thread(id)?.state.settled === true && m.thread(id)?.state.transcript.length === 4,
      );
      expect(JSON.stringify(c.model.thread(id)?.state.transcript.at(-1))).toContain(`effort=${nextLevel}`);

      // Restart daemon: thread.state reports the persisted level without starting the native worker,
      // and the next prompt resumes with the persisted level.
      c.close();
      await t.stop();
      t = await f.launch();
      c = client(t.daemon);
      c.subscribe(INDEX_TOPIC);
      c.subscribe(threadTopic(id));
      await until(c, "thread listed after restart", (m) => m.index.threads.has(id));
      expect((await c.call("thread.state", { threadId: id })) as Record<string, unknown>).toMatchObject({
        thinkingLevel: nextLevel,
      });
      expect(c.model.index.threads.get(id)?.process.state).toBe("stopped");

      await c.call("thread.prompt", { threadId: id, text: "effort?" });
      await until(
        c,
        "restored effort reply",
        (m) => m.thread(id)?.state.settled === true && m.thread(id)?.state.transcript.length === 6,
      );
      expect(JSON.stringify(c.model.thread(id)?.state.transcript.at(-1))).toContain(`effort=${nextLevel}`);
    } finally {
      c.close();
      await t.stop();
      removeDir(t);
    }
  },
  20000,
);
