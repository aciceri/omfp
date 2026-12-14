// Models of a thread on the host side (`pi/features/models.ts`): a real pi session with a faux reasoning model, its
// kernel port answering the stored choice as the kernel's `thread_models` table would.

import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { fauxProvider } from "@earendil-works/pi-ai";
import type { AvailableModels } from "@omfp/protocol";
import type { ThreadHostContext } from "../../src/pi/feature.ts";
import {
  type ModelChoiceState,
  ModelHostMethods,
  models,
  STORED_CHOICE_METHOD,
  type StoredModelChoice,
} from "../../src/pi/features/models.ts";
import { DEFAULT_MODEL } from "../../src/pi/models.ts";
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
async function started(stored: StoredModelChoice | null) {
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
  await models.attach?.(host);
  return { kernel, session, asked };
}

// spec: DMN-944
test("thinking levels are the model's and a set level is applied", async () => {
  const { kernel, session } = await started(null);
  const { levels } = (await kernel.call(ModelHostMethods.levels, null)) as { levels: string[] };
  expect(levels).toContain("high");
  const state = (await kernel.call(ModelHostMethods.setThinking, { level: "high" })) as ModelChoiceState;
  expect(state).toEqual({ model: { id: "faux-1", name: "Faux 1", provider: "faux" }, thinkingLevel: "high" });
  expect(session.thinkingLevel).toBe("high");
  await expect(kernel.call(ModelHostMethods.setThinking, { level: "loud" })).rejects.toThrow("unknown thinking level");
  session.dispose();
});

// spec: DMN-943, DMN-940
test("a model needs a credential; a credential written while the session runs makes it usable", async () => {
  const { kernel, session } = await started(null);
  const choice = { provider: DEFAULT_MODEL.provider, modelId: DEFAULT_MODEL.id };
  await expect(kernel.call(ModelHostMethods.set, { provider: "anthropic", modelId: "nope" })).rejects.toThrow(
    "unknown model",
  );
  await expect(kernel.call(ModelHostMethods.set, choice)).rejects.toThrow("anthropic");
  const listed = (await kernel.call(ModelHostMethods.list, null)) as { models: { provider: string }[] };
  expect(listed.models.some(({ provider }) => provider === "anthropic")).toBe(false);

  // A login made after the session started (here: a stored key, no network) is seen without a restart.
  mkdirSync(sandbox.init(SCRIPT).agentDir, { recursive: true });
  writeFileSync(
    join(sandbox.init(SCRIPT).agentDir, "auth.json"),
    JSON.stringify({ anthropic: { type: "api_key", key: "sk-test" } }),
  );
  const state = (await kernel.call(ModelHostMethods.set, choice)) as ModelChoiceState;
  expect(state.model).toEqual({ id: "claude-opus-5-5", name: "Claude Opus 5.5", provider: "anthropic" });
  expect(session.model?.id).toBe("claude-opus-5-5");
  const after = (await kernel.call(ModelHostMethods.list, null)) as { models: { id: string }[] };
  expect(after.models.map(({ id }) => id)).toContain("claude-opus-5-5");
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
    const listed = (await kernel.call(ModelHostMethods.list, null)) as AvailableModels;
    expect(listed.models).toContainEqual(expect.objectContaining(model));
    await kernel.call(ModelHostMethods.setThinking, { level: "off" });
    const applied = (await kernel.call(ModelHostMethods.set, choice)) as ModelChoiceState;
    const { levels } = (await kernel.call(ModelHostMethods.levels, null)) as { levels: string[] };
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
    const listed = (await kernel.call(ModelHostMethods.list, null)) as AvailableModels;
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
      models: [{ id: "faux-1", name: "Faux 1", provider: "faux" }],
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
