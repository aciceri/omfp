// Models of a thread on the host side (`pi/features/models.ts`): a real pi session with a faux reasoning model, its
// kernel port answering the stored choice as the kernel's `thread_models` table would.

import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { type AgentSession, SessionManager } from "@earendil-works/pi-coding-agent";
import { type AvailableModels, threadTopic } from "@omfp/protocol";
import {
  RECOVERED_CHOICE_METHOD,
  STORED_CHOICE_METHOD,
  type StoredModelChoice,
  SUCCESSOR_CHOICE_METHOD,
} from "../../src/agent/model-choice.ts";
import { type ModelChoiceState, Models } from "../../src/agent/operations.ts";
import type { KernelContext } from "../../src/kernel/context.ts";
import type { ThreadHostContext } from "../../src/pi/feature.ts";
import { models } from "../../src/pi/features/models.ts";
import { DEFAULT_MODEL, extraProviders } from "../../src/pi/models.ts";
import { createThreadSession } from "../../src/pi/session.ts";
import { Endpoint } from "../../src/rpc.ts";
import { AgentTelemetry } from "../../src/telemetry/agent.ts";
import { RawSocket, removeDir, resultOf, testDaemon } from "../kernel/support.ts";
import { PiSandbox } from "../thread/support.ts";

const SCRIPT = fileURLToPath(new URL("./faux-thinking.ts", import.meta.url));

let sandbox: PiSandbox;

beforeEach(() => {
  sandbox = new PiSandbox();
});

afterEach(() => {
  sandbox.dispose();
});

/** A host with the models feature attached, `stored` as the kernel's choice; `kernel` calls it. */
async function started(stored: StoredModelChoice | null, prepare?: (session: AgentSession) => void) {
  const kernel: Endpoint = new Endpoint({ postMessage: (message) => queueMicrotask(() => endpoint.receive(message)) });
  const endpoint: Endpoint = new Endpoint({ postMessage: (message) => queueMicrotask(() => kernel.receive(message)) });
  const asked: unknown[] = [];
  const host: ThreadHostContext = {
    init: sandbox.init(SCRIPT),
    endpoint,
    emit: () => {},
    callKernel: async (method, params) => {
      asked.push({ method, params });
      return stored;
    },
    session: () => session,
    telemetry: new AgentTelemetry(
      sandbox.init(SCRIPT),
      () => undefined,
      () => [],
    ),
  };
  const { session } = await createThreadSession(host, [models]);
  prepare?.(session);
  await models.attach?.(host);
  return { kernel, session, asked };
}

// spec: DMN-944
test("thinking levels are the model's and a set level is applied", async () => {
  const { kernel, session } = await started(null);
  const { levels } = (await kernel.call(Models.levels.name, null)) as { levels: string[] };
  expect(levels).toContain("high");
  const state = (await kernel.call(Models.setThinking.name, { level: "high" })) as ModelChoiceState;
  expect(state).toEqual({ model: { id: "faux-1", name: "Faux 1", provider: "faux" }, thinkingLevel: "high" });
  expect(session.thinkingLevel).toBe("high");
  await expect(kernel.call(Models.setThinking.name, { level: "loud" })).rejects.toThrow("unknown thinking level");
  session.dispose();
});

// spec: DMN-943, DMN-940
test("a model needs a credential; a credential written while the session runs makes it usable", async () => {
  const { kernel, session } = await started(null);
  const choice = { provider: DEFAULT_MODEL.provider, modelId: DEFAULT_MODEL.id };
  await expect(kernel.call(Models.set.name, { provider: "anthropic", modelId: "nope" })).rejects.toThrow(
    "unknown model",
  );
  await expect(kernel.call(Models.set.name, choice)).rejects.toThrow("anthropic");
  const listed = (await kernel.call(Models.list.name, null)) as { models: { provider: string }[] };
  expect(listed.models.some(({ provider }) => provider === "anthropic")).toBe(false);

  // A login made after the session started (here: a stored key, no network) is seen without a restart.
  mkdirSync(sandbox.init(SCRIPT).agentDir, { recursive: true });
  writeFileSync(
    join(sandbox.init(SCRIPT).agentDir, "auth.json"),
    JSON.stringify({ anthropic: { type: "api_key", key: "sk-test" } }),
  );
  const state = (await kernel.call(Models.set.name, choice)) as ModelChoiceState;
  expect(state.model).toEqual({ id: "claude-opus-5-6", name: "Claude Opus 5.6", provider: "anthropic" });
  expect(session.model?.id).toBe("claude-opus-5-6");
  const after = (await kernel.call(Models.list.name, null)) as { models: { id: string }[] };
  expect(after.models.map(({ id }) => id)).toContain("claude-opus-5-6");
  session.dispose();
});

// spec: DMN-940, DMN-943, DMN-944
test.each([
  ["openai", "low"],
  ["openai-codex", "minimal"],
] as const)("the offline catalog lists GPT-6.3 Astra for %s and requires thinking", async (provider, minimum) => {
  const { kernel, session } = await started(null);
  try {
    const { agentDir } = sandbox.init(SCRIPT);
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(
      join(agentDir, "auth.json"),
      JSON.stringify({
        openai: { type: "api_key", key: "sk-test" },
        "openai-codex": { type: "oauth", access: "fake", refresh: "fake", expires: Date.now() + 3_600_000 },
      }),
    );
    const choice = { provider, modelId: "gpt-6.3-astra" };
    const model = { provider: choice.provider, id: choice.modelId, name: "GPT-6.3 Astra" };
    const listed = (await kernel.call(Models.list.name, null)) as AvailableModels;
    expect(listed.models).toContainEqual(expect.objectContaining(model));
    expect(await kernel.call(Models.setThinking.name, { level: "off" })).toMatchObject({ thinkingLevel: "off" });
    const applied = (await kernel.call(Models.set.name, choice)) as ModelChoiceState;
    const { levels } = (await kernel.call(Models.levels.name, null)) as { levels: string[] };
    expect(applied.model).toEqual(model);
    expect(levels).toContain("low");
    expect(levels).not.toContain("off");
    expect(levels[0]).toBe(minimum);
    expect(applied.thinkingLevel).toBe(minimum);
  } finally {
    session.dispose();
  }
});

// spec: PRT-628
test("model discovery forwards Pi's optional metadata without changing identifiers", async () => {
  const { kernel, session } = await started(null);
  try {
    const { provider } = fauxProvider({
      provider: "local",
      models: [
        { id: "org/preset", name: "Preset model", label: "preset", rank: 0 },
        { id: "cached", name: "Cached model", rank: 1 },
        { id: "other", name: "Other model", label: "community" },
        { id: "plain", name: "Plain model" },
      ],
    });
    session.modelRuntime.registerNativeProvider(provider);
    const listed = (await kernel.call(Models.list.name, null)) as AvailableModels;
    expect(listed.models.filter((model) => model.provider === "local")).toEqual([
      { provider: "local", id: "org/preset", name: "Preset model", label: "preset", rank: 0 },
      { provider: "local", id: "cached", name: "Cached model", rank: 1 },
      { provider: "local", id: "other", name: "Other model", label: "community" },
      { provider: "local", id: "plain", name: "Plain model" },
    ]);
  } finally {
    session.dispose();
  }
});

// spec: DMN-945
test("a started host applies the thread's stored choice; a model it cannot use is skipped", async () => {
  const { session, asked } = await started({ provider: "anthropic", modelId: "claude-opus-5-5", thinkingLevel: "low" });
  expect(asked).toEqual([{ method: STORED_CHOICE_METHOD, params: { threadId: "thread-1" } }]);
  // No anthropic credential in the sandbox: the faux model stays, the level applies.
  expect(session.model?.id).toBe("faux-1");
  expect(session.thinkingLevel).toBe("low");
  session.dispose();
});

// spec: DMN-943, DMN-944, DMN-945
test("the daemon stores what a thread was set with, for its own host only", async () => {
  const daemon = await testDaemon({
    model: { faux: SCRIPT },
    threadHost: new URL("../../src/hosts/thread.ts", import.meta.url),
    // A real pi session starts in its worker: slower than the fake hosts' deadline allows on a loaded machine.
    timing: { deadlineMs: 15_000, heartbeatMs: 500, maxRestarts: 3, restartWindowMs: 60_000 },
  });
  const socket = await RawSocket.ready(daemon.daemon);
  try {
    const index = resultOf(await socket.request("subscribe", { topic: "index" })) as {
      state: { workspaces: { id: string }[] };
    };
    const workspaceId = index.state.workspaces[0]?.id;
    const thread = resultOf(await socket.request("threads.create", { workspace: { id: workspaceId } })) as {
      id: string;
    };
    const threadId = thread.id;
    expect(resultOf(await socket.request("thread.thinking_levels", { threadId }))).toMatchObject({
      levels: expect.arrayContaining(["off", "high"]),
    });
    expect(resultOf(await socket.request("thread.set_thinking", { threadId, level: "high" }))).toEqual({});
    expect(
      await socket.request("thread.set_model", { threadId, provider: "anthropic", modelId: "claude-opus-5-5" }),
    ).toMatchObject({ ok: false, error: { code: "omp_error" } });
    expect(resultOf(await socket.request("thread.models", { threadId }))).toEqual({
      models: [
        {
          id: "faux-1",
          name: "Faux 1",
          provider: "faux",
          thinkingLevels: ["off", "minimal", "low", "medium", "high"],
        },
      ],
    });
    expect(await socket.request(STORED_CHOICE_METHOD, { threadId })).toMatchObject({
      ok: false,
      error: { code: "unauthorized" },
    });
    const db = new Database(join(daemon.dataDir, "omfp.sqlite"), { readonly: true });
    expect(
      db.query("SELECT provider, model_id, thinking_level FROM thread_models WHERE thread_id = ?").get(threadId),
    ).toEqual({ provider: null, model_id: null, thinking_level: "high" });
    db.close();
  } finally {
    socket.close();
    await daemon.stop();
    removeDir(daemon);
  }
});

// spec: DMN-1707
test("a saved built-in choice can be restored when its catalog entry returns", async () => {
  const stored = { provider: "radius", modelId: "balanced", thinkingLevel: "high" } as const;
  const blocked = await started(stored);
  try {
    expect(await blocked.kernel.call(Models.current.name, null)).toMatchObject({ model: null });
  } finally {
    blocked.session.dispose();
  }
  // Simulate a later catalog that supplies the saved identity, with a credential-free test provider.
  const { provider } = fauxProvider({
    provider: stored.provider,
    models: [{ id: stored.modelId, name: "Balanced", reasoning: true }],
  });
  extraProviders.add(provider);
  try {
    const restored = await started(stored);
    try {
      expect(await restored.kernel.call(Models.current.name, null)).toMatchObject({
        model: { provider: stored.provider, id: stored.modelId },
        thinkingLevel: stored.thinkingLevel,
      });
    } finally {
      restored.session.dispose();
    }
  } finally {
    extraProviders.delete(provider);
  }
});

// spec: DMN-1705
test("a retired model with an unauthenticated provider stays blocked without checking other providers", async () => {
  const stored = { provider: "openai", modelId: "gpt-6.1-astra", thinkingLevel: "off" };
  const providers: (string | undefined)[] = [];
  const { kernel, session, asked } = await started(stored, (session) => {
    spyOn(session.modelRuntime, "getAvailable").mockImplementation(async (provider) => {
      providers.push(provider);
      throw new Error("unable to refresh credentials");
    });
  });
  try {
    expect(providers).toEqual([stored.provider]);
    expect(asked).toEqual([{ method: STORED_CHOICE_METHOD, params: { threadId: "thread-1" } }]);
    expect(await kernel.call(Models.current.name, null)).toMatchObject({ model: null });
    expect(await kernel.call(Models.levels.name, null)).toEqual({ levels: [] });
  } finally {
    session.dispose();
  }
});

// spec: DMN-1705
test("a model that reappears during credential lookup is not permanently replaced", async () => {
  const stored = { provider: "openai", modelId: "gpt-6.1-astra", thinkingLevel: "low" };
  const { kernel, session, asked } = await started(stored, (session) => {
    const runtime = session.modelRuntime;
    const successor = runtime.getModel(stored.provider, "gpt-6.3-astra");
    if (successor === undefined) throw new Error("expected bundled successor");
    spyOn(runtime, "getAvailable").mockImplementation(async () => {
      const getModel = runtime.getModel.bind(runtime);
      spyOn(runtime, "getModel").mockImplementation((provider, id) =>
        provider === stored.provider && id === stored.modelId ? { ...successor, id } : getModel(provider, id),
      );
      return [successor];
    });
  });
  try {
    expect(asked).toEqual([{ method: STORED_CHOICE_METHOD, params: { threadId: "thread-1" } }]);
    expect(await kernel.call(Models.current.name, null)).toMatchObject({ model: null });
  } finally {
    session.dispose();
  }
});

// spec: DMN-1706
test("a running thread's own agent cannot replace its saved choice through startup restore", async () => {
  const { promise: context, resolve: capture } = Promise.withResolvers<KernelContext>();
  const daemon = await testDaemon({ features: [{ install: capture }] });
  const socket = await RawSocket.ready(daemon.daemon);
  try {
    const k = await context;
    const index = resultOf(await socket.request("subscribe", { topic: "index" })) as {
      state: { workspaces: { id: string }[] };
    };
    const { id: threadId } = resultOf(
      await socket.request("threads.create", { workspace: { id: index.state.workspaces[0]?.id } }),
    ) as { id: string };
    resultOf(await socket.request("thread.state", { threadId }));
    expect(k.threads.require(threadId).hostState).toBe("running");
    using db = new Database(join(daemon.dataDir, "omfp.sqlite"));
    const expected = { provider: "openai", modelId: "gpt-6.1-astra", thinkingLevel: "low" };
    db.query("INSERT INTO thread_models (thread_id, provider, model_id, thinking_level) VALUES (?, ?, ?, ?)").run(
      threadId,
      expected.provider,
      expected.modelId,
      expected.thinkingLevel,
    );
    const choice = db.query(
      "SELECT provider, model_id AS modelId, thinking_level AS thinkingLevel FROM thread_models WHERE thread_id = ?",
    );
    await expect(
      k.methods.call(
        SUCCESSOR_CHOICE_METHOD,
        { threadId, provider: expected.provider, modelId: "gpt-6.3-astra", thinkingLevel: "medium", expected },
        { client: `thread/${threadId}`, connection: null, principal: { kind: "agent", threadId } },
      ),
    ).rejects.toMatchObject({ code: "unauthorized" });
    expect(choice.get(threadId)).toEqual(expected);
  } finally {
    socket.close();
    await daemon.stop();
    removeDir(daemon);
  }
});

// spec: DMN-1705, DMN-1706, DMN-1707, DMN-1709
test.each(["stored", "unset", "session", "pinned", "present", "raced", "stalled"] as const)(
  "a numbered model choice is restored conservatively (%s)",
  async (source) => {
    const provider = "openai";
    const retiredId = "gpt-6.1-astra";
    const modelId = "gpt-6.3-astra";
    const fixtures = { raced: "./racing-model-host.ts", stalled: "./stalled-model-host.ts" };
    const entry = source === "raced" || source === "stalled" ? fixtures[source] : "../../src/hosts/thread.ts";
    const options = {
      model: source === "pinned" ? { provider, id: retiredId } : { faux: SCRIPT },
      threadHost: new URL(entry, import.meta.url),
      timing: {
        deadlineMs: source === "stalled" ? 6_000 : 15_000,
        heartbeatMs: 500,
        maxRestarts: source === "stalled" ? 0 : 3,
        restartWindowMs: 60_000,
      },
    };
    const daemon = await testDaemon(options);
    const socket = await RawSocket.ready(daemon.daemon);
    try {
      // A local credential is enough to switch models; the test never calls a model endpoint.
      mkdirSync(join(daemon.dataDir, "pi-agent"), { recursive: true });
      writeFileSync(
        join(daemon.dataDir, "pi-agent", "auth.json"),
        JSON.stringify({ openai: { type: "api_key", key: "sk-test" } }),
      );
      const index = resultOf(await socket.request("subscribe", { topic: "index" })) as {
        state: { workspaces: { id: string }[] };
      };
      const { id: threadId } = resultOf(
        await socket.request("threads.create", { workspace: { id: index.state.workspaces[0]?.id }, tools: [] }),
      ) as { id: string };
      const { cwd, sessionDir } = resultOf(await socket.request("thread.session", { threadId })) as {
        cwd: string;
        sessionDir: string;
      };
      const history = SessionManager.create(cwd, sessionDir);
      if (source === "session") {
        history.appendModelChange(provider, retiredId);
        history.appendThinkingLevelChange("off");
      } else if (source === "unset") {
        history.appendModelChange("faux", "faux-1");
        history.appendThinkingLevelChange("high");
      }
      history.appendMessage({
        role: "user",
        content: [{ type: "text", text: "existing private context" }],
        timestamp: 0,
      });
      history.appendMessage(fauxAssistantMessage("existing reply"));
      using db = new Database(join(daemon.dataDir, "omfp.sqlite"));
      if (source !== "session" && source !== "pinned") {
        db.query("INSERT INTO thread_models (thread_id, provider, model_id, thinking_level) VALUES (?, ?, ?, ?)").run(
          threadId,
          provider,
          source === "present" ? "gpt-6.2-astra" : retiredId,
          source === "unset" ? null : "off",
        );
      }
      const choice = db.query("SELECT provider, model_id, thinking_level FROM thread_models WHERE thread_id = ?");
      const state = resultOf(await socket.request("thread.state", { threadId }));
      if (source === "pinned") {
        expect(state).toMatchObject({ model: null });
        expect(choice.get(threadId)).toBeNull();
        return;
      }
      if (source === "present") {
        expect(state).toMatchObject({ model: { provider, id: "gpt-6.2-astra" } });
        expect(choice.get(threadId)).toEqual({ provider, model_id: "gpt-6.2-astra", thinking_level: "off" });
        return;
      }
      if (source === "stalled") {
        expect(state).toMatchObject({ model: null });
        expect(existsSync(join(daemon.dataDir, "pi-agent", "availability-aborted"))).toBe(true);
        expect(choice.get(threadId)).toEqual({ provider, model_id: retiredId, thinking_level: "off" });
        const snapshot = resultOf(await socket.request("subscribe", { topic: threadTopic(threadId) }));
        expect(JSON.stringify(snapshot)).toContain("existing private context");
        expect(await socket.request("thread.prompt", { threadId, text: "do not send" })).toMatchObject({
          ok: false,
          error: {
            code: "omp_error",
            message: expect.stringContaining(`stored model ${provider}/${retiredId} is not usable`),
          },
        });
        return;
      }
      if (source === "raced") {
        expect(state).toMatchObject({ model: null });
        expect(choice.get(threadId)).toEqual({ provider, model_id: "gpt-6.2-astra", thinking_level: "medium" });
        expect(
          SessionManager.continueRecent(cwd, sessionDir)
            .getBranch()
            .some((entry) => entry.type === "model_change" && entry.modelId === modelId),
        ).toBe(false);
        return;
      }
      const thinkingLevel = source === "unset" ? "high" : "low";
      expect(state).toMatchObject({
        model: { provider, id: modelId },
        thinkingLevel,
        interactions: [],
        notices: [],
      });
      expect(choice.get(threadId)).toEqual({ provider, model_id: modelId, thinking_level: thinkingLevel });
      expect(
        SessionManager.continueRecent(cwd, sessionDir)
          .getBranch()
          .findLast((entry) => entry.type === "model_change"),
      ).toMatchObject({ provider, modelId });
      expect(await socket.request(SUCCESSOR_CHOICE_METHOD, { threadId, provider, modelId })).toMatchObject({
        ok: false,
        error: { code: "unauthorized" },
      });
      expect(resultOf(await socket.request("thread.session", { threadId }))).toMatchObject({ messageCount: 2 });
      resultOf(await socket.request("thread.stop", { threadId }));
      expect(resultOf(await socket.request("thread.state", { threadId }))).toMatchObject({
        model: { provider, id: modelId },
        thinkingLevel,
      });
      expect(choice.get(threadId)).toEqual({ provider, model_id: modelId, thinking_level: thinkingLevel });
    } finally {
      socket.close();
      await daemon.stop();
      removeDir(daemon);
    }
  },
  30_000,
);

// spec: DMN-1707, DMN-1701, DMN-1708, DMN-1703
test.each(["stored", "session", "pinned"] as const)(
  "a removed built-in model (%s) does not route the conversation to another model",
  async (source) => {
    const removed = { provider: "radius", id: "balanced" };
    const daemon = await testDaemon({
      model: source === "pinned" ? removed : { faux: SCRIPT },
      threadHost: new URL("../../src/hosts/thread.ts", import.meta.url),
      timing: { deadlineMs: 15_000, heartbeatMs: 500, maxRestarts: 3, restartWindowMs: 60_000 },
    });
    const socket = await RawSocket.ready(daemon.daemon);
    try {
      const index = resultOf(await socket.request("subscribe", { topic: "index" })) as {
        state: { workspaces: { id: string }[] };
      };
      const { id: threadId } = resultOf(
        await socket.request("threads.create", { workspace: { id: index.state.workspaces[0]?.id }, tools: [] }),
      ) as { id: string };
      const { cwd, sessionDir } = resultOf(await socket.request("thread.session", { threadId })) as {
        cwd: string;
        sessionDir: string;
      };
      const history = SessionManager.create(cwd, sessionDir);
      if (source === "session") {
        history.appendModelChange(removed.provider, removed.id);
        history.appendThinkingLevelChange("high");
      }
      history.appendMessage({
        role: "user",
        content: [{ type: "text", text: "existing private context" }],
        timestamp: 0,
      });
      // A routing model's reply can name a different (physical) model.
      history.appendMessage({ ...fauxAssistantMessage("existing reply"), model: "faux-1" });
      if (source === "stored") {
        using db = new Database(join(daemon.dataDir, "omfp.sqlite"));
        db.query("INSERT INTO thread_models (thread_id, provider, model_id, thinking_level) VALUES (?, ?, ?, ?)").run(
          threadId,
          removed.provider,
          removed.id,
          "high",
        );
      }

      const snapshot = resultOf(await socket.request("subscribe", { topic: threadTopic(threadId) }));
      expect(JSON.stringify(snapshot)).toContain("existing private context");
      expect(resultOf(await socket.request("thread.state", { threadId }))).toMatchObject({ model: null });
      if (source === "pinned") {
        expect(resultOf(await socket.request("thread.thinking_levels", { threadId }))).toEqual({ levels: [] });
      }
      const session = resultOf(await socket.request("thread.session", { threadId }));
      expect(session).toMatchObject({ messageCount: 2 });
      expect(session).not.toHaveProperty("model");
      if (source === "session") {
        using db = new Database(join(daemon.dataDir, "omfp.sqlite"), { readonly: true });
        expect(
          db.query("SELECT provider, model_id, thinking_level FROM thread_models WHERE thread_id = ?").get(threadId),
        ).toEqual({ provider: "radius", model_id: "balanced", thinking_level: "high" });
        expect(
          await socket.request(RECOVERED_CHOICE_METHOD, { threadId, provider: "wrong", modelId: "wrong" }),
        ).toMatchObject({
          ok: false,
          error: { code: "unauthorized" },
        });
      }
      const forbidden = [
        ["thread.prompt", { text: "do not send" }],
        ["thread.follow_up", { text: "do not send" }],
        ["thread.compact", {}],
        ["thread.navigate", { entryId: "unused", summarize: true }],
      ] as const;
      for (const [method, params] of forbidden) {
        expect(await socket.request(method, { threadId, ...params })).toMatchObject({
          ok: false,
          error: { code: "omp_error", message: expect.stringContaining("stored model radius/balanced is not usable") },
        });
      }

      // Selecting an actual model recovers the same conversation, even with a retired daemon pin.
      mkdirSync(join(daemon.dataDir, "pi-agent"), { recursive: true });
      writeFileSync(
        join(daemon.dataDir, "pi-agent", "auth.json"),
        JSON.stringify({ anthropic: { type: "api_key", key: "sk-test" } }),
      );
      resultOf(
        await socket.request("thread.set_model", {
          threadId,
          provider: DEFAULT_MODEL.provider,
          modelId: DEFAULT_MODEL.id,
        }),
      );
      resultOf(await socket.request("thread.stop", { threadId }));
      expect(resultOf(await socket.request("thread.state", { threadId }))).toMatchObject({
        model: DEFAULT_MODEL,
        thinkingLevel: source === "pinned" ? "medium" : "high",
      });
      expect(resultOf(await socket.request("thread.session", { threadId }))).toMatchObject({ messageCount: 2 });
    } finally {
      socket.close();
      await daemon.stop();
      removeDir(daemon);
    }
  },
  30_000,
);

// spec: DMN-958
test("threads.create's model and thinking level are the new thread's from its start", async () => {
  const daemon = await testDaemon({
    model: { faux: SCRIPT },
    threadHost: new URL("../../src/hosts/thread.ts", import.meta.url),
    timing: { deadlineMs: 15_000, heartbeatMs: 500, maxRestarts: 3, restartWindowMs: 60_000 },
  });
  // A stored key, so the host can switch to the model; nothing here sends a prompt to it.
  mkdirSync(join(daemon.dataDir, "pi-agent"), { recursive: true });
  writeFileSync(
    join(daemon.dataDir, "pi-agent", "auth.json"),
    JSON.stringify({ anthropic: { type: "api_key", key: "sk-test" } }),
  );
  const socket = await RawSocket.ready(daemon.daemon);
  try {
    const index = resultOf(await socket.request("subscribe", { topic: "index" })) as {
      state: { workspaces: { id: string }[]; threads: unknown[] };
    };
    const workspace = { id: index.state.workspaces[0]?.id };
    expect(await socket.request("threads.create", { workspace, model: "anthropic/no-such-model" })).toMatchObject({
      ok: false,
      error: { code: "bad_request" },
    });
    expect(await socket.request("threads.create", { workspace, thinkingLevel: "loud" })).toMatchObject({
      ok: false,
      error: { code: "bad_request" },
    });
    const { id: threadId } = resultOf(
      await socket.request("threads.create", { workspace, model: "anthropic/claude-opus-5-5", thinkingLevel: "low" }),
    ) as { id: string };
    const state = resultOf(await socket.request("thread.state", { threadId })) as {
      model: { provider: string; id: string } | null;
      thinkingLevel: string;
    };
    expect(state.model).toMatchObject({ provider: "anthropic", id: "claude-opus-5-5" });
    expect(state.thinkingLevel).toBe("low");
  } finally {
    socket.close();
    await daemon.stop();
    removeDir(daemon);
  }
});
