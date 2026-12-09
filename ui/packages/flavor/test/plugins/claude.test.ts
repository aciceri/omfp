/** Claude always prepares a no-tools voice router from the selected thread's model. */
import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Context, RpcFailure } from "@omfp/daemon/workspace";
import type { ClaudeLiveOptions } from "../../src/live/claude.ts";
import { createClaudeSessionStore } from "../../src/live/claude-session.ts";
import { live } from "../../src/live/index.ts";
import { createVoiceMemoryStore, type VoiceMemory } from "../../src/live/voice-memory.ts";

type Method = (params: { threadId: string }, caller: { window: number; client: string }) => unknown;

// spec: DMN-1640
test("keeps finalized voice memory across process stops but forgets it on thread deletion", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "omfp-claude-lifetime-"));
  const threadId = "selected";
  const store = createVoiceMemoryStore(dataDir);
  const saved: VoiceMemory = {
    turns: 1,
    lines: [{ turn: 1, role: "user", text: "Remember this", final: true }],
    conversation: [{ role: "user", text: "Remember this" }],
  };
  const events = new Map<string, (id: string) => unknown>();
  let failure: RpcFailure | undefined;
  const ctx = {
    dataDir,
    methods: { define() {} },
    window: { load() {} },
    on: (event: string, handler: (id: string) => unknown) => events.set(event, handler),
    effect() {},
    async call(method: string, input: unknown) {
      expect(method).toBe("thread.session");
      expect(input).toEqual({ threadId });
      if (failure) throw failure;
      return { process: { state: "stopped" } };
    },
  } as unknown as Context;
  try {
    await store.remember(threadId, saved);
    live(ctx, { claude: { binary: "/unused", orgId: "9bec5800-2be7-4e31-b970-b72def60d239" } });
    const stopped = events.get("thread/stopped");
    if (!stopped) throw new Error("Missing thread lifecycle handler");
    const readFresh = () => createVoiceMemoryStore(dataDir).read(threadId);
    await stopped(threadId);
    expect(await readFresh()).toEqual(saved);
    failure = new RpcFailure("timeout", "Cannot check whether the thread still exists.");
    await stopped(threadId);
    expect(await readFresh()).toEqual(saved);
    failure = new RpcFailure("not_found", "Thread was deleted.");
    await stopped(threadId);
    expect(await readFresh()).toBeUndefined();
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

// spec: DMN-1617, DMN-1619, DMN-1633
test.each([undefined, true, { search: async () => "Some public evidence." }] satisfies ClaudeLiveOptions["router"][])(
  "prepares the selected thread's router with config %p",
  async (router) => {
    const dataDir = await mkdtemp(join(tmpdir(), "omfp-claude-router-"));
    const methods = new Map<string, Method>();
    const created = Promise.withResolvers<unknown>();
    const deleted = Promise.withResolvers<unknown>();
    const params = { threadId: "selected" };
    const caller = { window: 12, client: "window" };
    const ctx = {
      dataDir,
      methods: {
        define: (name: string, method: Method) => methods.set(name, method),
      },
      window: { load() {} },
      threads: {
        async follow() {
          return { summary: { workspaceId: "workspace" }, state: { transcript: [], settled: false }, async stop() {} };
        },
        async signal() {},
      },
      on() {},
      effect() {},
      async call(method: string, input: unknown) {
        if (method === "thread.session") {
          expect(input).toEqual(params);
          return { model: "anthropic/test" };
        }
        if (method === "threads.create") {
          created.resolve(input);
          return { id: "helper" };
        }
        if (method === "thread.state") return { model: { provider: "anthropic", id: "test" }, settled: true };
        if (method === "threads.delete") {
          deleted.resolve(input);
          return {};
        }
        throw new Error(`Unexpected call: ${method}`);
      },
    } as unknown as Context;
    try {
      await createClaudeSessionStore(dataDir).save({ cookie: "sessionKey=fake", expiresAt: Date.now() + 60_000 });
      live(ctx, {
        claude: {
          binary: "/unused",
          orgId: "9bec5800-2be7-4e31-b970-b72def60d239",
          ...(router === undefined ? {} : { router }),
        },
      });
      expect(methods.has("live.connect")).toBe(false);
      // A busy selected thread does not open Dictate, so this exercises setup without a live wire.
      const connect = methods.get("live.claude.connect");
      if (!connect) throw new Error("Claude backend was not installed");
      await connect(params, caller);
      expect(methods.get("live.state")?.(params, caller)).toMatchObject({ session: { backend: "claude" } });
      expect(await created.promise).toMatchObject({
        workspace: { id: "workspace" },
        model: "anthropic/test",
        tools: [],
        ephemeral: true,
      });
      await methods.get("live.stop")?.(params, caller);
      expect(await deleted.promise).toEqual({ threadId: "helper" });
    } finally {
      await methods.get("live.stop")?.(params, caller);
      await rm(dataDir, { force: true, recursive: true });
    }
  },
);
