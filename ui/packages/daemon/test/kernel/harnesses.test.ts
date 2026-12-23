// Native conversation through the daemon, its WebSocket and real worker supervision (PRT-639, DMN-1735).
import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { INDEX_TOPIC, threadTopic } from "@omfp/protocol";
import { client, RawSocket, removeDir, testDaemon, testDaemonPaths, until } from "./support.ts";

function configured() {
  const paths = testDaemonPaths();
  const home = join(paths.dir, "home"),
    work = join(paths.dir, "work");
  for (const dir of [home, work]) mkdirSync(dir);
  const common = {
    command: [process.execPath],
    workspaces: [paths.workspaces[0]],
    access: "full",
    tools: "native",
    slots: 1,
    login: "approved@example.invalid",
  };
  const claude = {
    ...common,
    id: "Work",
    account: "business",
    kind: "claude",
    home: work,
    sdk: fileURLToPath(new URL("../fixtures/claude-sdk.ts", import.meta.url)),
  };
  const codex = {
    ...common,
    id: "Home",
    account: "personal",
    kind: "codex",
    home,
    command: [process.execPath, fileURLToPath(new URL("../fixtures/codex-peer.ts", import.meta.url)), "normal"],
  };
  const write = (profiles: unknown[]) =>
    writeFileSync(join(paths.dir, "harnesses.json"), JSON.stringify({ version: 1, node: "local", profiles }));
  write([claude, codex]);
  return {
    claude,
    codex,
    write,
    launch: () =>
      testDaemon(
        {
          configDir: paths.dir,
          threadHost: new URL("../fixtures/missing-host.ts", import.meta.url),
          timing: { deadlineMs: 5000, heartbeatMs: 2000, maxRestarts: 1, restartWindowMs: 30000 },
        },
        paths,
      ),
  };
}

// spec: PRT-639, DMN-1735
for (const [kind, answer] of [
  ["claude", "resumed"],
  ["codex", "reply follow"],
] as const)
  test(`a ${kind} thread starts and resumes without any Pi worker, including cold reads`, async () => {
    const f = configured();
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
        prompt: "start",
      });
      expect(saved.harness).toEqual(profile.identity);
      expect(saved.agentMethods).toEqual([]);
      const threadId = saved.id;
      c.subscribe(threadTopic(threadId));
      await until(
        c,
        "initial native reply",
        (m) => m.thread(threadId)?.state.transcript.length === 2 && m.thread(threadId)?.state.settled === true,
      );
      const id = c.model.thread(threadId)?.state.session?.session_id;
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
        (m) => m.index.threads.has(threadId) && m.thread(threadId)?.state.transcript.length === 2,
      );
      expect(c.model.index.threads.get(threadId)?.harness).toEqual(profile.identity);
      expect(c.model.thread(threadId)?.state.session?.session_id).toBe(id);
      await expect(c.call("thread.models", { threadId })).rejects.toThrow(/does not offer/);
      expect(c.model.index.threads.get(threadId)?.process.state).toBe("stopped");
      await expect(c.call("threads.fork", { threadId })).rejects.toThrow(/native/);
      await expect(c.call("threads.update", { threadId, approvalMode: "write" })).rejects.toThrow(/profile/);
      await c.call("thread.prompt", { threadId, text: "follow" });
      await until(
        c,
        "native follow-up",
        (m) => m.thread(threadId)?.state.transcript.length === 4 && m.thread(threadId)?.state.settled === true,
      );
      expect(JSON.stringify(c.model.thread(threadId)?.state.transcript.at(-1))).toContain(answer);
      expect(c.model.thread(threadId)?.state.session?.session_id).toBe(id);
      f.write([]);
      await expect(c.call("thread.prompt", { threadId, text: "revoked" })).rejects.toThrow(/original/);
      expect(c.model.thread(threadId)?.state.transcript.length).toBe(4);
    } finally {
      c.close();
      await t.stop();
      removeDir(t);
    }
  }, 20000);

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
